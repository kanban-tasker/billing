import { inject, injectable } from 'inversify';
import type { Knex } from 'knex';
import { TYPES } from '../../../../di/types.js';
import type { AccountDeletionClaim } from '../../domain/AccountDeletionRepository.js';
import { AccountDeletionLeaseDao } from './AccountDeletionLeaseDao.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';

type Row = Record<string, unknown>;
export type DeletionSnapshotProgress = 'advanced' | 'complete' | 'attention' | 'lost';

@injectable()
export class AccountDeletionSnapshotDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  async advance(
    claim: AccountDeletionClaim,
    environments: Readonly<Record<string, string>>
  ): Promise<DeletionSnapshotProgress> {
    return this.db.transaction(async (transaction) => {
      const ownership = new AccountDeletionLeaseDao(transaction);

      if (!await ownership.lock(claim))
        return 'lost';

      if (await this.hasUnresolvedPriorWork(transaction, claim)) {
        await ownership.owned(claim).update({
          status: 'attention',
          failure_code: 'account_deletion_prior_provider_outcome_uncertain',
          claim_token: null,
          locked_by: null,
          locked_until: null,
          updated_at: new WorkLeaseDao(transaction).nowExpression()
        });

        return 'attention';
      }

      const operation = await ownership.owned(claim).first();

      if (operation.snapshot_complete)
        return 'complete';

      const subscriptions = operation.stage === 'snapshot_subscriptions';

      if (!subscriptions && operation.stage !== 'snapshot_customers')
        return 'lost';

      const query = transaction(subscriptions ? 'billing_subscriptions' : 'billing_provider_customers')
        .where({ billing_account_id: claim.billingAccountId })
        .where('id', '>', Number(operation.snapshot_cursor)).orderBy('id').limit(100);

      if (subscriptions) {
        query.where({ product_code: claim.productCode }).andWhere((builder) => {
          builder.whereIn('status', ['active', 'trialing', 'past_due', 'unpaid'])
            .orWhere((external) => {
              external.whereIn('provider', ['apple', 'google_play']).whereNot('status', 'canceled');
            });
        });
      }

      const rows: Row[] = await query;
      const now = await new WorkLeaseDao(transaction).now();

      for (const row of rows)
        await this.freezeStep(transaction, claim, row, subscriptions, environments, now);

      const exhausted = rows.length < 100;

      await ownership.owned(claim).update({
        stage: exhausted ? (subscriptions ? 'snapshot_customers' : 'provider_cleanup') : operation.stage,
        snapshot_cursor: exhausted ? 0 : Number(rows.at(-1)!.id),
        snapshot_complete: exhausted && !subscriptions,
        updated_at: now
      });
      await ownership.checkpoint(claim);

      return exhausted && !subscriptions ? 'complete' : 'advanced';
    });
  }

  private async hasUnresolvedPriorWork(transaction: Knex.Transaction, claim: AccountDeletionClaim): Promise<boolean> {
    return Boolean(await transaction('billing_provider_operations')
      .where({ billing_account_id: claim.billingAccountId, product_code: claim.productCode })
      .whereIn('status', ['pending', 'processing', 'uncertain', 'attention'])
      .whereNotIn('operation_kind', ['account-delete.subscription.cancel', 'account-delete.customer.anonymize'])
      .select('operation_id').first());
  }

  private async freezeStep(
    transaction: Knex.Transaction,
    claim: AccountDeletionClaim,
    row: Row,
    subscription: boolean,
    environments: Readonly<Record<string, string>>,
    now: Date
  ): Promise<void> {
    const provider = String(row.provider);

    const request = subscription
      ? { providerSubscriptionId: String(row.provider_subscription_id), mode: 'immediate' }
      : { providerCustomerId: String(row.provider_customer_id), email: null, displayName: null };

    await transaction('billing_account_deletion_steps').insert({
      deletion_operation_id: claim.operationId,
      kind: subscription ? 'subscription.cancel' : 'customer.anonymize',
      resource_id: row.id,
      provider,
      provider_environment: row.provider_environment ?? environments[provider] ?? 'unknown',
      request_json: JSON.stringify(request),
      status: 'pending',
      created_at: now,
      updated_at: now
    }).onConflict(['deletion_operation_id', 'kind', 'resource_id']).ignore();
  }
}
