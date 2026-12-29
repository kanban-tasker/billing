import { inject, injectable } from 'inversify';
import type { Knex } from 'knex';
import { TYPES } from '../../../../di/types.js';
import type { AccountDeletionClaim } from '../../domain/AccountDeletionRepository.js';
import type { AccountDeletionProviderResult } from '../../domain/AccountDeletionProviderStep.js';
import { AccountDeletionLeaseDao } from './AccountDeletionLeaseDao.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';

@injectable()
export class AccountDeletionStepDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  async next(claim: AccountDeletionClaim): Promise<Record<string, unknown> | undefined> {
    return this.db.transaction(async (transaction) => {
      const ownership = new AccountDeletionLeaseDao(transaction);

      if (!await ownership.lock(claim))
        return undefined;

      const operation = await ownership.owned(claim).where({ snapshot_complete: true, stage: 'provider_cleanup' }).first();

      if (!operation)
        return undefined;

      return transaction('billing_account_deletion_steps')
        .where({ deletion_operation_id: claim.operationId, status: 'pending' }).orderBy('id').first();
    });
  }

  async complete(claim: AccountDeletionClaim, stepId: number, result: AccountDeletionProviderResult): Promise<boolean> {
    return this.db.transaction(async (transaction) => {
      const ownership = new AccountDeletionLeaseDao(transaction);

      if (!await ownership.lock(claim))
        return false;

      const changed = await transaction('billing_account_deletion_steps')
        .where({
          deletion_operation_id: claim.operationId,
          id: stepId,
          status: 'pending',
          provider: result.provider
        })
        .update({
          status: 'succeeded',
          result_json: JSON.stringify(result),
          provider_operation_id: result.providerOperationId,
          warning_code: result.warningCode,
          updated_at: new WorkLeaseDao(transaction).nowExpression()
        });

      if (changed === 1)
        await ownership.checkpoint(claim);

      return changed === 1;
    });
  }

  async finishProviderCleanup(claim: AccountDeletionClaim): Promise<boolean> {
    return this.db.transaction(async (transaction) => {
      const ownership = new AccountDeletionLeaseDao(transaction);

      if (!await ownership.lock(claim))
        return false;

      const unresolved = await transaction('billing_account_deletion_steps')
        .where({ deletion_operation_id: claim.operationId }).whereNot('status', 'succeeded').select('id').first();

      if (unresolved)
        return false;

      const changed = await ownership.owned(claim).where({ snapshot_complete: true, stage: 'provider_cleanup' }).update({
        stage: 'local_cleanup',
        updated_at: new WorkLeaseDao(transaction).nowExpression()
      });

      return changed === 1;
    });
  }

  async requireAttention(claim: AccountDeletionClaim, failureCode: string): Promise<boolean> {
    if (!/^[a-z0-9_]{1,120}$/.test(failureCode))
      throw new Error('Deletion failure code is invalid.');

    return this.db.transaction(async (transaction) => {
      const ownership = new AccountDeletionLeaseDao(transaction);

      if (!await ownership.lock(claim))
        return false;

      const changed = await ownership.owned(claim).update({
        status: 'attention',
        failure_code: failureCode,
        claim_token: null,
        locked_by: null,
        locked_until: null,
        updated_at: new WorkLeaseDao(transaction).nowExpression()
      });

      return changed === 1;
    });
  }
}
