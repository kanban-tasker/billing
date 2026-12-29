import { GooglePlayTokenExecutionContext } from '../../../google-play/infrastructure/GooglePlayTokenExecutionContext.js';
import { ProviderOperationExecutionContextImpl } from '../../../providers/infrastructure/ProviderOperationExecutionContextImpl.js';
import { JobExecutionContextImpl } from '../JobExecutionContextImpl.js';
import { ProviderEventExecutionContextImpl } from '../../../webhooks/infrastructure/ProviderEventExecutionContextImpl.js';
import { LeaseLostError } from '../../domain/WorkLease.js';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { configService } from '../../../../config.js';
import type { WorkLease } from '../../domain/WorkLease.js';
import { providerOperationAccountEligible } from '../../../providers/domain/ProviderOperationAccountEligibility.js';

type LeaseTable =
  | 'billing_account_deletions'
  | 'billing_provider_operations'
  | 'billing_usage_outbox'
  | 'billing_jobs'
  | 'billing_product_event_deliveries'
  | 'billing_provider_events';

/** Shared SQL mechanics only; queue/event policy remains in its owning DAO. */
export class WorkLeaseDao {
  constructor(private readonly db: Knex) {}

  async assertExecutionAuthority(): Promise<void> {
    const job = JobExecutionContextImpl.current();
    if (job) {
      const jobQuery = this.owned('billing_jobs', { job_id: job.jobId }, job.claim);
      if (!String(this.db.client.config.client).includes('sqlite')) jobQuery.forUpdate();
      if (!(await jobQuery.first())) throw new LeaseLostError();
    }
    const operation = ProviderOperationExecutionContextImpl.current();

    if (operation) {
      const account = await this.db('billing_accounts')
        .where({
          id: operation.input.billingAccountId,
          product_code: operation.input.productCode,
          lifecycle_generation: operation.input.accountGeneration
        })
        .first();

      if (!account || !providerOperationAccountEligible(operation.input, {
        generation: Number(account.lifecycle_generation),
        deleted: Boolean(account.deleted_at),
        deletionPending: Boolean(account.deletion_requested_at),
        deletionOperationId: account.deletion_operation_id == null ? null : String(account.deletion_operation_id)
      }))
        throw new LeaseLostError();

      const operationQuery = this.owned('billing_provider_operations', { operation_id: operation.id }, operation.claim);
      if (this.db.client.config.client === 'pg') operationQuery.forUpdate();
      if (!(await operationQuery.first())) throw new LeaseLostError();
    }

    const claim = ProviderEventExecutionContextImpl.current();
    if (claim) {
      const query = this.owned('billing_provider_events', { id: claim.id }, claim.lease, 'processing_status');
      if (!String(this.db.client.config.client).includes('sqlite')) query.forUpdate();
      if (!(await query.first())) throw new LeaseLostError();
    }
    const google = GooglePlayTokenExecutionContext.current();
    if (google) {
      const tokenQuery = this.db('billing_google_play_purchase_tokens')
        .where({ purchase_token_hash: google.purchaseTokenHash, operation_lock_id: google.token })
        .where(this.timestampExpression('operation_locked_until'), '>', this.nowExpression());
      if (this.db.client.config.client === 'pg') tokenQuery.forUpdate();
      if (!(await tokenQuery.first())) throw new LeaseLostError();
    }
  }

  nowExpression(): Knex.Raw {
    return String(this.db.client.config.client).includes('sqlite')
      ? this.db.raw("round((julianday('now') - 2440587.5) * 86400000)")
      : this.db.raw('clock_timestamp()');
  }

  timestampExpression(column: string): Knex.Raw {
    if (!String(this.db.client.config.client).includes('sqlite')) return this.db.raw('??', [column]);
    return this.db.raw(
      "case when typeof(??) in ('integer', 'real') then ?? else round((julianday(??) - 2440587.5) * 86400000) end",
      [column, column, column]
    );
  }

  async now(): Promise<Date> {
    const [row] = await this.db.select({ now: this.nowExpression() });
    return row.now instanceof Date ? row.now : new Date(typeof row.now === 'number' ? row.now : String(row.now));
  }

  async issue(owner: string): Promise<WorkLease> {
    const now = await this.now();
    return {
      token: randomUUID(),
      owner,
      expiresAt: new Date(now.getTime() + configService.getNumber('jobs.queue.leaseDurationMs'))
    };
  }

  owned(
    table: LeaseTable,
    identity: Record<string, string | number>,
    lease: WorkLease,
    statusColumn = 'status',
    processingStatus = 'processing'
  ) {
    return this.db(table)
      .where({ ...identity, claim_token: lease.token, locked_by: lease.owner, [statusColumn]: processingStatus })
      .where('locked_until', '>', this.nowExpression());
  }

  async renew(
    table: LeaseTable,
    identity: Record<string, string | number>,
    lease: WorkLease,
    statusColumn = 'status',
    processingStatus = 'processing'
  ): Promise<boolean> {
    const next = await this.issue(lease.owner);
    return (
      (await this.owned(table, identity, lease, statusColumn, processingStatus).update({
        locked_until: next.expiresAt
      })) > 0
    );
  }
}
