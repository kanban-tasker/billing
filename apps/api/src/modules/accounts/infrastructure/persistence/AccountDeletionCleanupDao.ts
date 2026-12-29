import { inject, injectable } from 'inversify';
import type { Knex } from 'knex';
import { TYPES } from '../../../../di/types.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { ReviewAccessDao } from '../../../review-access/infrastructure/persistence/ReviewAccessDao.js';
import { TimelineDao } from '../../../timeline/infrastructure/persistence/TimelineDao.js';
import type { AccountDeletionClaim } from '../../domain/AccountDeletionRepository.js';
import { AccountDeletionLeaseDao } from './AccountDeletionLeaseDao.js';

export type AccountDeletionCleanupProgress = 'advanced' | 'ready' | 'lost';

@injectable()
export class AccountDeletionCleanupDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  async advance(claim: AccountDeletionClaim): Promise<AccountDeletionCleanupProgress> {
    return this.db.transaction(async (transaction) => {
      const ownership = new AccountDeletionLeaseDao(transaction);

      if (!await ownership.lock(claim))
        return 'lost';

      if (!await ownership.owned(claim).where({ stage: 'local_cleanup', snapshot_complete: true }).first())
        return 'lost';

      const advanced = await this.cancelLocalSubscriptions(transaction, claim) ||
        await this.revokeReviewGrants(transaction, claim) ||
        await this.revokeTestAuthorizations(transaction, claim) ||
        await this.removeAppleLinks(transaction, claim);

      if (advanced) {
        await ownership.checkpoint(claim);

        return 'advanced';
      }

      return this.publishCompletion(transaction, claim, ownership);
    });
  }

  private async cancelLocalSubscriptions(transaction: Knex.Transaction, claim: AccountDeletionClaim): Promise<boolean> {
    const rows = await transaction('billing_subscriptions')
      .where({ billing_account_id: claim.billingAccountId, product_code: claim.productCode })
      .whereIn('status', ['active', 'trialing', 'past_due', 'unpaid']).orderBy('id').select('id').limit(25);

    if (!rows.length)
      return false;

    await transaction('billing_subscriptions').whereIn('id', rows.map(row => Number(row.id))).update({
      status: 'canceled',
      cancel_at_period_end: false,
      current_period_end: transaction.fn.now(),
      updated_at: transaction.fn.now()
    });

    return true;
  }

  private async revokeReviewGrants(transaction: Knex.Transaction, claim: AccountDeletionClaim): Promise<boolean> {
    const rows = await transaction('billing_plan_access_grants')
      .where({ billing_account_id: claim.billingAccountId, product_code: claim.productCode, status: 'active' })
      .orderBy('id').select('id', 'version').limit(25);

    for (const row of rows) {
      const revoked = await new ReviewAccessDao(transaction)
        .revokePlanAccessGrantForDeletion(claim, Number(row.id), Number(row.version));

      if (!revoked)
        throw new Error('Owned account deletion could not revoke its review grant.');
    }

    return rows.length > 0;
  }

  private async revokeTestAuthorizations(transaction: Knex.Transaction, claim: AccountDeletionClaim): Promise<boolean> {
    const rows = await transaction('billing_test_purchase_authorizations')
      .where({ billing_account_id: claim.billingAccountId, product_code: claim.productCode, status: 'active' })
      .orderBy('id').select('id').limit(25);

    if (!rows.length)
      return false;

    await transaction('billing_test_purchase_authorizations').whereIn('id', rows.map(row => Number(row.id))).update({
      status: 'revoked',
      revoked_at: transaction.fn.now(),
      revoked_by_subject: 'account-deletion',
      revocation_reason_code: 'account_deleted',
      version: transaction.raw('version + 1'),
      updated_at: transaction.fn.now()
    });

    return true;
  }

  private async removeAppleLinks(transaction: Knex.Transaction, claim: AccountDeletionClaim): Promise<boolean> {
    const rows = await transaction('billing_apple_account_links')
      .where({ billing_account_id: claim.billingAccountId }).orderBy('id').select('id').limit(25);

    if (!rows.length)
      return false;

    await transaction('billing_apple_account_links').whereIn('id', rows.map(row => Number(row.id))).delete();

    return true;
  }

  private async publishCompletion(
    transaction: Knex.Transaction,
    claim: AccountDeletionClaim,
    ownership: AccountDeletionLeaseDao
  ): Promise<AccountDeletionCleanupProgress> {
    const unresolved = await transaction('billing_account_deletion_steps')
      .where({ deletion_operation_id: claim.operationId }).whereNot('status', 'succeeded').select('id').first();

    if (unresolved)
      throw new Error('Deletion provider work is not complete.');

    const warnings = await transaction('billing_account_deletion_steps')
      .where({ deletion_operation_id: claim.operationId }).whereNotNull('warning_code').distinct('warning_code').limit(20);

    const canceled = await transaction('billing_account_deletion_steps')
      .where({ deletion_operation_id: claim.operationId, kind: 'subscription.cancel', status: 'succeeded' })
      .whereNull('warning_code').count({ count: '*' }).first();

    const warningCodes = warnings.map(row => String(row.warning_code)).sort();

    const result = {
      canceledSubscriptionCount: Number(canceled?.count ?? 0),
      contactAnonymized: !warningCodes.includes('billing_provider_contact_anonymization_not_supported'),
      warningCodes
    };

    const now = await new WorkLeaseDao(transaction).now();

    await transaction('billing_accounts').where({ id: claim.billingAccountId }).update({
      email: null,
      display_name: null,
      contact_deleted_at: now,
      updated_at: now
    });

    await new TimelineDao(transaction).append({
      productCode: claim.productCode,
      billingAccountId: claim.billingAccountId,
      category: 'account',
      eventType: 'account.privacy_deleted',
      severity: warningCodes.length ? 'warning' : 'info',
      summary: 'Billing account deletion cleanup completed; awaiting product confirmation.',
      deduplicationKey: `account-deletion:${claim.operationId}`,
      metadata: result
    });

    const updated = await ownership.owned(claim).update({
      status: 'ready_for_product_confirmation',
      stage: 'product_confirmation',
      result_json: JSON.stringify(result),
      claim_token: null,
      locked_by: null,
      locked_until: null,
      failure_code: null,
      updated_at: now
    });

    if (updated !== 1)
      throw new Error('Account deletion completion lost its owner.');

    return 'ready';
  }
}
