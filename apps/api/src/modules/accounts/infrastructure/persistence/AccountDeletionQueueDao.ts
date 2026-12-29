import { inject, injectable } from 'inversify';
import type { Knex } from 'knex';
import { TYPES } from '../../../../di/types.js';
import { configService } from '../../../../config.js';
import { JobDao } from '../../../jobs/infrastructure/persistence/JobDao.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import type { AccountDeletionQueueRecovery } from '../../domain/AccountDeletionQueueRecovery.js';

@injectable()
export class AccountDeletionQueueDao implements AccountDeletionQueueRecovery {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  async recoverDue(limit: number): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('Deletion recovery batch is invalid.');

    const rows = await this.due(this.db)
      .select('operation_id', 'billing_account_id')
      .orderBy('operation_id')
      .limit(limit);

    for (const row of rows)
      await this.recover(String(row.operation_id), Number(row.billing_account_id));

    return rows.length;
  }

  private async recover(operationId: string, accountId: number): Promise<void> {
    await this.db.transaction(async transaction => {
      const accountQuery = transaction('billing_accounts').where({ id: accountId });

      if (transaction.client.config.client === 'pg')
        accountQuery.forUpdate();

      const account = await accountQuery.first();

      if (!account?.deleted_at || !account.deletion_requested_at || account.deletion_operation_id !== operationId)
        return;

      const operationQuery = this.due(transaction).where({ operation_id: operationId, account_generation: account.lifecycle_generation });

      if (transaction.client.config.client === 'pg')
        operationQuery.forUpdate();

      const operation = await operationQuery.first();

      if (!operation)
        return;

      const jobId = `account-deletion:${operationId}`;
      const job = await transaction('billing_jobs').where({ job_id: jobId }).first();

      if (job && ['queued', 'processing'].includes(String(job.status)))
        return;

      if (job) {
        // A failed/cancelled dispatch is an operator gate, never a fresh retry budget.
        await this.due(transaction).where({ operation_id: operationId }).update({
          status: 'attention',
          failure_code: 'account_deletion_recovery_exhausted',
          claim_token: null,
          locked_by: null,
          locked_until: null,
          updated_at: new WorkLeaseDao(transaction).nowExpression()
        });

        return;
      }

      await new JobDao(transaction).enqueue(configService.getString('jobs.queue.name'), {
        jobId,
        jobType: 'account-deletion.recover',
        maxAttempts: 5,
        payload: {
          operationId,
          accountId: String(account.external_account_id),
          productCode: String(account.product_code)
        }
      });
    });
  }

  private due(db: Knex) {
    const clock = new WorkLeaseDao(db);

    return db('billing_account_deletions').where({ workflow_version: 1 }).whereIn('status', ['pending', 'processing'])
      .where(clock.timestampExpression('retry_after'), '<=', clock.nowExpression())
      .andWhere((query) => {
        query.whereNull('locked_until')
          .orWhere(clock.timestampExpression('locked_until'), '<=', clock.nowExpression());
      })
      .whereNotExists(db('billing_jobs').select(db.raw('1')).whereIn('billing_jobs.status', ['queued', 'processing'])
        .whereRaw("billing_jobs.job_id = 'account-deletion:' || billing_account_deletions.operation_id"))
      .whereExists(db('billing_accounts').select(db.raw('1')).whereNotNull('deleted_at').whereNotNull('deletion_requested_at')
        .whereRaw('billing_accounts.id = billing_account_deletions.billing_account_id')
        .whereRaw('billing_accounts.lifecycle_generation = billing_account_deletions.account_generation')
        .whereRaw('billing_accounts.deletion_operation_id = billing_account_deletions.operation_id'));
  }
}
