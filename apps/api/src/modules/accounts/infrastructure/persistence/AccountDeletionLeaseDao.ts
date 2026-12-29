import type { Knex } from 'knex';
import type { AccountDeletionClaim } from '../../domain/AccountDeletionRepository.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { LeaseLostError } from '../../../jobs/domain/WorkLease.js';

/** Account first, operation second: every deletion stage uses the same lock order. */
export class AccountDeletionLeaseDao {
  constructor(private readonly transaction: Knex.Transaction) {}

  async lock(claim: AccountDeletionClaim): Promise<boolean> {
    const account = this.transaction('billing_accounts').where({
      id: claim.billingAccountId,
      product_code: claim.productCode,
      lifecycle_generation: claim.accountGeneration,
      deletion_operation_id: claim.operationId
    }).whereNotNull('deletion_requested_at').whereNotNull('deleted_at');

    if (this.transaction.client.config.client === 'pg')
      account.forUpdate();

    if (!await account.first())
      return false;

    const operation = this.owned(claim).where({ workflow_version: 1 });

    if (this.transaction.client.config.client === 'pg')
      operation.forUpdate();

    return Boolean(await operation.first());
  }

  owned(claim: AccountDeletionClaim) {
    return new WorkLeaseDao(this.transaction)
      .owned('billing_account_deletions', { operation_id: claim.operationId }, claim.lease);
  }

  async checkpoint(claim: AccountDeletionClaim): Promise<void> {
    const changed = await this.owned(claim).update({ updated_at: new WorkLeaseDao(this.transaction).nowExpression() });

    if (changed !== 1)
      throw new LeaseLostError();
  }
}
