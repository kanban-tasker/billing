import { randomUUID } from 'node:crypto';
import { inject, injectable } from 'inversify';
import type { Knex } from 'knex';
import { TYPES } from '../../../../di/types.js';
import { parseJson, stringifyJson } from '../../../../db/knex.js';
import type { BillingJob, ClaimedBillingJob, EnqueueJobInput } from '../../domain/JobQueue.js';

const TABLE = 'billing_jobs';
import { WorkLeaseDao } from './WorkLeaseDao.js';
import { safeErrorMetadata } from '../../../../telemetry/SafeTelemetry.js';
import { runningMetadata } from '../../../reconciliation/infrastructure/persistence/RunMetadata.js';

@injectable()
export class JobDao {
  constructor(@inject(TYPES.Knex) private readonly knex: Knex) {}

  async enqueue(queueName: string, input: EnqueueJobInput): Promise<BillingJob> {
    const now = await new WorkLeaseDao(this.knex).now();
    const jobId = input.jobId ?? randomUUID();
    const row = {
      job_id: jobId,
      queue_name: queueName,
      job_type: input.jobType,
      payload_json: stringifyJson(input.payload ?? {}),
      status: 'queued',
      attempts: 0,
      max_attempts: input.maxAttempts ?? 5,
      run_after: input.runAfter ?? now,
      created_at: now,
      updated_at: now
    };
    await this.knex(TABLE).insert(row).onConflict('job_id').ignore();
    const inserted = await this.knex(TABLE).where({ job_id: jobId }).first();
    return toJob(inserted);
  }

  async claimDue(queueName: string, workerId: string, limit: number): Promise<ClaimedBillingJob[]> {
    return this.knex.transaction(async trx => {
      const leases = new WorkLeaseDao(trx);
      const now = await leases.now();
      const query = trx(TABLE).where({ queue_name: queueName }).where(builder => {
        builder.where(queued => { queued.where({ status: 'queued' }).where('run_after', '<=', now); })
          .orWhere(processing => { processing.where({ status: 'processing' }).where(expired => {
            expired.where('locked_until', '<=', now).orWhere(legacy => { legacy.whereNull('locked_until').where('locked_at', '<=', new Date(now.getTime() - 30 * 60_000)); });
          }); });
      }).orderBy('run_after').orderBy('id').limit(limit);
      if (!String(trx.client.config.client).includes('sqlite')) query.forUpdate().skipLocked();
      const rows = await query;
      const claimed: ClaimedBillingJob[] = [];
      for (const row of rows) {
        // The expired queue row is locked here, including on the last exhausted
        // attempt. Never infer an abandoned run from its age or provider.
        if (row.job_type === 'reconciliation.run' && row.status === 'processing') {
          await this.interruptRun(trx, row, 'Reconciliation interrupted after the worker lease expired.');
        }
        if (Number(row.attempts) >= Number(row.max_attempts)) {
          await trx(TABLE).where({ id: row.id }).update({ status: 'failed', claim_token: null, locked_until: null, locked_by: null, locked_at: null, last_error: 'Processing attempts exhausted.', updated_at: now });
          continue;
        }
        const claim = await leases.issue(workerId);
        await trx(TABLE).where({ id: row.id }).update({ status: 'processing', claim_token: claim.token,
          locked_until: claim.expiresAt, locked_by: workerId, locked_at: now, attempts: trx.raw('attempts + 1'), updated_at: now });
        claimed.push({ ...toJob(await trx(TABLE).where({ id: row.id }).first()), claim });
      }
      return claimed;
    });
  }

  renew(job: ClaimedBillingJob): Promise<boolean> {
    return new WorkLeaseDao(this.knex).renew(TABLE, { job_id: job.jobId }, job.claim);
  }

  async complete(job: ClaimedBillingJob): Promise<boolean> {
    return this.release(job, { status: 'completed', completed_at: this.knex.fn.now(),
      locked_at: null, locked_by: null, claim_token: null, locked_until: null, last_error: null, updated_at: this.knex.fn.now() });
  }

  async defer(job: ClaimedBillingJob, nextRunAt: Date): Promise<boolean> {
    return this.release(job, { status: 'queued', run_after: nextRunAt, completed_at: null,
      attempts: this.knex.raw('attempts - 1'), locked_at: null, locked_by: null, claim_token: null,
      locked_until: null, last_error: null, updated_at: this.knex.fn.now() });
  }

  async fail(job: ClaimedBillingJob, error: unknown, nextRunAt?: Date, permanent = false): Promise<boolean> {
    return this.release(job, { status: permanent || job.attempts >= job.maxAttempts ? 'failed' : 'queued',
      run_after: nextRunAt ?? new Date(Date.now() + Math.min(300_000, 5_000 * job.attempts)),
      locked_at: null, locked_by: null, claim_token: null, locked_until: null,
      last_error: JSON.stringify(safeErrorMetadata(error)), updated_at: this.knex.fn.now() });
  }

  private async release(job: ClaimedBillingJob, fields: Record<string, unknown>): Promise<boolean> {
    const owned = (db: Knex) => new WorkLeaseDao(db).owned(TABLE, { job_id: job.jobId }, job.claim);
    if (job.jobType !== 'reconciliation.run') return (await owned(this.knex).update(fields)) > 0;
    return this.knex.transaction(async trx => {
      const changed = await owned(trx).where({ id: job.id, attempts: job.attempts, job_type: job.jobType }).update(fields);
      if (!changed) return false;
      // Deferral can reuse the attempt number. Close unfinished work before
      // releasing the lock, even if the provider or final history write failed.
      await this.interruptRun(trx, job, 'Reconciliation interrupted before the job released its lease.');
      return true;
    });
  }

  private async interruptRun(trx: Knex.Transaction, job: { id: number; attempts: number }, message: string) {
    await trx('billing_reconciliation_runs').where({ status: 'running', metadata_json: runningMetadata(job) })
      .update({ status: 'failed', completed_at: trx.fn.now(), error_message: message, metadata_json: stringifyJson({}) });
  }

  async list(filters: { status?: string | undefined; jobType?: string | undefined } = {}): Promise<BillingJob[]> {
    const query = this.knex(TABLE).orderBy('created_at', 'desc').limit(200);
    if (filters.status) query.where({ status: filters.status });
    if (filters.jobType) query.where({ job_type: filters.jobType });
    return (await query).map(toJob);
  }
}

function toJob(row: Record<string, unknown>): BillingJob {
  return {
    id: Number(row.id),
    jobId: String(row.job_id),
    queueName: String(row.queue_name),
    jobType: String(row.job_type),
    payload: parseJson(row.payload_json, {}),
    status: String(row.status) as BillingJob['status'],
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    runAfter: dateFrom(row.run_after),
    lockedAt: row.locked_at ? dateFrom(row.locked_at) : null,
    lockedBy: row.locked_by ? String(row.locked_by) : null,
    completedAt: row.completed_at ? dateFrom(row.completed_at) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: dateFrom(row.created_at),
    updatedAt: dateFrom(row.updated_at)
  };
}

function dateFrom(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === 'number') return new Date(value);
  if (typeof value === 'string') {
    const numeric = Number(value);
    if (value.trim() && Number.isFinite(numeric)) return new Date(numeric);
  }
  return new Date(String(value));
}
