import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { insertAndReturnId, stringifyJson } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import { LeaseLostError } from '../../../jobs/domain/WorkLease.js';
import { JobExecutionContextImpl } from '../../../jobs/infrastructure/JobExecutionContextImpl.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { runningMetadata } from './RunMetadata.js';
import type { ReconciliationCompletionInput } from '../../domain/ReconciliationRepository.js';

@injectable()
export class ReconciliationDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  // Lock the queue row before the run, in the same order as claimDue. Never
  // hold the transaction open across a provider read or persist the lease token.
  private async write<T>(action: (trx: Knex.Transaction, marker: string) => Promise<T>): Promise<T> {
    return this.db.transaction(async trx => {
      const job = JobExecutionContextImpl.current();
      if (job) {
        const claim = new WorkLeaseDao(trx).owned('billing_jobs', {
          id: job.id, job_id: job.jobId, job_type: 'reconciliation.run', attempts: job.attempts
        }, job.claim);
        if (trx.client.config.client === 'pg') claim.forUpdate();
        if (!await claim.first('id')) throw new LeaseLostError();
      }
      return action(trx, runningMetadata(job));
    });
  }

  async createRun(input: { provider: string; repair: boolean }): Promise<Record<string, unknown>> {
    return this.write(async (trx, marker) => {
      const id = await insertAndReturnId(trx, 'billing_reconciliation_runs', {
        provider: input.provider, repair: input.repair, status: 'running', metadata_json: marker
      });
      return trx('billing_reconciliation_runs').where({ id }).first();
    });
  }

  findRun(id: string | number): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_reconciliation_runs').where({ id }).first();
  }

  async addItem(input: {
    runId: number;
    provider: string;
    resourceType: string;
    providerResourceId: string;
    localResourceId?: string | null | undefined;
    driftType: string;
    actionTaken?: string | undefined;
    before?: unknown;
    after?: unknown;
  }): Promise<Record<string, unknown>> {
    return this.write(async (trx, marker) => {
      const run = trx('billing_reconciliation_runs').where({ id: input.runId, status: 'running', metadata_json: marker });
      if (trx.client.config.client === 'pg') run.forUpdate();
      if (!await run.first('id')) throw new LeaseLostError();
      const id = await insertAndReturnId(trx, 'billing_reconciliation_items', {
        run_id: input.runId,
        provider: input.provider,
        resource_type: input.resourceType,
        provider_resource_id: input.providerResourceId,
        local_resource_id: input.localResourceId ?? null,
        drift_type: input.driftType,
        action_taken: input.actionTaken ?? 'detected',
        before_json: stringifyJson(input.before ?? null),
        after_json: stringifyJson(input.after ?? null)
      });
      return trx('billing_reconciliation_items').where({ id }).first();
    });
  }

  private finishRun(id: number, fields: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.write(async (trx, marker) => {
      const changed = await trx('billing_reconciliation_runs').where({ id, status: 'running', metadata_json: marker })
        .update({ metadata_json: stringifyJson({}), ...fields, completed_at: trx.fn.now() });
      if (changed !== 1) throw new LeaseLostError();
      return trx('billing_reconciliation_runs').where({ id }).first();
    });
  }

  async completeRun(id: number, input: ReconciliationCompletionInput): Promise<Record<string, unknown>> {
    return this.finishRun(id, {
      status: 'completed',
      checked_count: input.checkedCount,
      drift_count: input.driftCount,
      repaired_count: input.repairedCount,
      ...(input.metadata ? { metadata_json: stringifyJson(input.metadata) } : {})
    });
  }

  async failRun(id: number, error: unknown): Promise<Record<string, unknown>> {
    return this.finishRun(id, {
      status: 'failed',
      error_message: error instanceof Error ? error.message : String(error)
    });
  }

  listRuns(limit = 100): Promise<Record<string, unknown>[]> {
    return this.db('billing_reconciliation_runs').orderBy('started_at', 'desc').limit(limit);
  }

  listItems(runId: number): Promise<Record<string, unknown>[]> {
    return this.db('billing_reconciliation_items').where({ run_id: runId }).orderBy('created_at', 'desc');
  }

  async localExists(provider: string, resourceType: string, providerResourceId: string): Promise<string | null> {
    if (resourceType === 'provider_event') {
      const row = await this.db('billing_provider_events').where({ provider, provider_event_id: providerResourceId }).first();
      return row ? String(row.id) : null;
    }
    if (resourceType === 'subscription') {
      const row = await this.db('billing_subscriptions').where({ provider, provider_subscription_id: providerResourceId }).first();
      return row ? String(row.id) : null;
    }
    if (resourceType === 'checkout_session') {
      const purchase = await this.db('billing_purchases').where({ provider, provider_checkout_session_id: providerResourceId }).first();
      if (purchase) return String(purchase.id);
      const checkout = await this.db('billing_checkout_sessions').where({ provider, provider_session_id: providerResourceId }).first();
      return checkout ? String(checkout.id) : null;
    }
    if (resourceType === 'refund') {
      const row = await this.db('billing_purchase_events').where({ provider, provider_object_id: providerResourceId, lifecycle_type: 'refund' }).first();
      return row ? String(row.id) : null;
    }
    if (resourceType === 'dispute') {
      const row = await this.db('billing_purchase_events').where({ provider, provider_object_id: providerResourceId, lifecycle_type: 'dispute' }).first();
      return row ? String(row.id) : null;
    }
    return null;
  }
}
