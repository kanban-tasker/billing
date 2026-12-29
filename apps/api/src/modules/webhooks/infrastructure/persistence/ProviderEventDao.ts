import { randomUUID } from 'node:crypto';
import { configService } from '../../../../config.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { JobDao } from '../../../jobs/infrastructure/persistence/JobDao.js';
import type { ProviderEventClaim, ProviderEventOutcome, ProviderEventRetry } from '../../domain/ProviderEventClaim.js';
import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { stringifyJson } from '../../../../db/knex.js';
import type { ProviderEventCreateInput } from '../../application/ProviderEventDtos.js';
import { safeErrorMetadata } from '../../../../telemetry/SafeTelemetry.js';

@injectable()
export class ProviderEventDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  async recoveryInventory(): Promise<unknown> {
    return this.db.transaction(async trx => {
      if (!String(trx.client.config.client).includes('sqlite')) await trx.raw('SET TRANSACTION READ ONLY');
      const migrated = await trx.schema.hasColumn('billing_provider_events', 'recovery_enabled');
      const totals = await trx('billing_provider_events').select('provider', 'processing_status')
        .count({ count: '*' }).groupBy('provider', 'processing_status');
      const query = trx('billing_provider_events').whereNot('processing_status', 'processed');
      if (migrated) query.where({ recovery_enabled: false });
      const counts = await query.clone().count({ count: '*' });
      const count = Number(counts[0]?.count ?? 0);
      const legacy = await query.select('id', 'provider', 'provider_event_id', 'event_type', 'processing_status', 'received_at')
        .orderBy('id').limit(1000);
      return { migrated, totals, excludedUnresolvedCount: Number(count), excludedUnresolved: legacy, truncated: Number(count) > legacy.length };
    });
  }

  listRecent(limit = 500): Promise<Record<string, unknown>[]> {
    return this.db('billing_provider_events').orderBy('received_at', 'desc').limit(limit);
  }

  listFailed(limit = 500): Promise<Record<string, unknown>[]> {
    return this.db('billing_provider_events').where({ processing_status: 'failed' }).orderBy('received_at', 'desc').limit(limit);
  }

  findById(id: number): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_provider_events').where({ id }).first();
  }

  find(provider: string, providerEventId: string, providerEnvironment?: string): Promise<Record<string, unknown> | undefined> {
    const query = this.db('billing_provider_events').where({ provider, provider_event_id: providerEventId });
    if (providerEnvironment) query.andWhere({ provider_environment: providerEnvironment });
    return query.first();
  }

  async create(input: ProviderEventCreateInput): Promise<number> {
    return this.db.transaction(async trx => {
      await trx('billing_provider_events').insert({ provider: input.provider, provider_environment: input.providerEnvironment ?? 'default',
        provider_event_id: input.providerEventId, event_type: input.eventType, payload_json: stringifyJson(input.payload),
        processing_status: 'received', recovery_enabled: true, next_attempt_at: input.recoveryNotBefore ?? await new WorkLeaseDao(trx).now(),
        recovery_max_attempts: input.provider === 'google_play' ? 12 : 5 }).onConflict().ignore();
      const dao = new ProviderEventDao(trx);
      const row = await dao.find(input.provider, input.providerEventId, input.providerEnvironment ?? undefined);
      if (!row) throw new Error('Provider event could not be persisted.');
      if (row.recovery_enabled) await dao.ensureRecoveryJob(row);
      return Number(row.id);
    });
  }

  async claim(id: number, triggeredBy: string, manual: boolean): Promise<ProviderEventClaim | undefined> {
    return this.db.transaction(async trx => {
      const query = trx('billing_provider_events').where({ id });
      if (!String(trx.client.config.client).includes('sqlite')) query.forUpdate();
      const row = await query.first();
      if (!row) return undefined;
      const leases = new WorkLeaseDao(trx);
      const now = await leases.now();
      const expiry = dateValue(row.locked_until);
      if (row.processing_status === 'processing' && expiry && expiry > now) return undefined;
      const attempts = manual ? 0 : Number(row.recovery_attempts);
      if (!manual && (!row.recovery_enabled || row.processing_status === 'processed' || attempts >= Number(row.recovery_max_attempts))) return undefined;
      if (!manual && row.next_attempt_at && dateValue(row.next_attempt_at)! > now) return undefined;
      const cycle = Number(row.recovery_cycle) + (manual ? 1 : 0);
      const lease = await leases.issue('provider-event-' + randomUUID());
      await trx('billing_provider_events').where({ id }).update({ processing_status: 'processing', recovery_enabled: true,
        claim_token: lease.token, locked_by: lease.owner, locked_until: lease.expiresAt,
        recovery_cycle: cycle, recovery_attempts: attempts + 1, attempt_count: trx.raw('attempt_count + 1'),
        processing_started_at: now, last_attempt_at: now, error_message: null });
      await trx('billing_provider_event_attempts').where({ provider_event_id: id, status: 'processing' })
        .update({ status: 'failed', completed_at: now, error_message: 'Processing lease expired before completion.' });
      const [attemptRow] = await trx('billing_provider_event_attempts').insert({ provider_event_id: id,
        triggered_by: triggeredBy, status: 'processing', started_at: now, metadata_json: '{}' }).returning('id');
      return { id, row, lease, triggeredBy, attemptRecordId: Number(attemptRow.id), attempt: attempts + 1, cycle };
    });
  }

  renew(claim: ProviderEventClaim): Promise<boolean> {
    return new WorkLeaseDao(this.db).renew('billing_provider_events', { id: claim.id }, claim.lease, 'processing_status');
  }

  async finish(claim: ProviderEventClaim, status: ProviderEventOutcome, metadata?: unknown, error?: unknown, retry?: ProviderEventRetry): Promise<boolean> {
    return this.db.transaction(async trx => {
      const now = await new WorkLeaseDao(trx).now();
      const attempts = status === 'deferred' ? Math.max(0, claim.attempt - 1) : claim.attempt;
      const next = new Date(now.getTime() + Math.max(Math.min(300_000, 5000 * 2 ** Math.max(0, attempts - 1)), Math.min(86_400_000, retry?.retryAfterMs ?? 0)));
      const count = await new WorkLeaseDao(trx).owned('billing_provider_events', { id: claim.id }, claim.lease, 'processing_status')
        .update({ processing_status: status === 'deferred' ? 'received' : status, processed_at: status === 'processed' ? now : null,
          claim_token: null, locked_by: null, locked_until: null, recovery_attempts: attempts,
          next_attempt_at: status === 'processed' || retry?.terminal ? null : next,
          ...(retry?.terminal ? { recovery_enabled: false } : {}),
          error_message: error === undefined ? null : JSON.stringify(safeErrorMetadata(error)) });
      if (!count) return false;
      await trx('billing_provider_event_attempts').where({ id: claim.attemptRecordId, provider_event_id: claim.id, status: 'processing' }).update({
        status, completed_at: now, error_message: error === undefined ? null : JSON.stringify(safeErrorMetadata(error)),
        metadata_json: stringifyJson(metadata ?? {}) });
      const dao = new ProviderEventDao(trx);
      const row = (await dao.findById(claim.id))!;
      if (status !== 'processed' && !retry?.terminal && attempts < Number(row.recovery_max_attempts)) await dao.ensureRecoveryJob(row);
      return true;
    });
  }

  async recoverDue(providers: string[], limit: number): Promise<number> {
    const now = new WorkLeaseDao(this.db).nowExpression();
    const exhausted = await this.db('billing_provider_events').where({ recovery_enabled: true, processing_status: 'processing' })
      .whereIn('provider', providers).where('recovery_attempts', '>=', this.db.ref('recovery_max_attempts'))
      .where('locked_until', '<=', now).select('id').limit(limit);
    for (const event of exhausted) await this.db.transaction(async trx => {
      const changed = await trx('billing_provider_events').where({ id: event.id, processing_status: 'processing' })
        .where('recovery_attempts', '>=', trx.ref('recovery_max_attempts')).where('locked_until', '<=', new WorkLeaseDao(trx).nowExpression())
        .update({ processing_status: 'failed', claim_token: null, locked_by: null, locked_until: null, next_attempt_at: null,
          error_message: 'Processing attempts exhausted after interruption.' });
      if (changed) await trx('billing_provider_event_attempts').where({ provider_event_id: event.id, status: 'processing' })
        .update({ status: 'failed', completed_at: await new WorkLeaseDao(trx).now(), error_message: 'Processing lease expired before completion.' });
    });
    const rows = await this.db('billing_provider_events').where({ recovery_enabled: true }).whereIn('provider', providers)
      .whereNot('processing_status', 'processed').where('recovery_attempts', '<', this.db.ref('recovery_max_attempts'))
      .where(builder => { builder.where('next_attempt_at', '<=', now).orWhereNull('next_attempt_at'); })
      .where(builder => { builder.whereNot('processing_status', 'processing').orWhere('locked_until', '<=', now); })
      .orderBy('id').limit(limit);
    for (const row of rows) await this.ensureRecoveryJob(row);
    return rows.length;
  }

  private async ensureRecoveryJob(row: Record<string, unknown>): Promise<void> {
    const accept = async (trx: Knex) => {
      const query = trx('billing_provider_events').where({ id: row.id });
      if (!String(trx.client.config.client).includes('sqlite')) query.forUpdate();
      const current = await query.first();
      if (!current?.recovery_enabled || current.processing_status === 'processed') return;
      let generation = Number(current.recovery_dispatch_generation);
      const identity = () => `provider-recovery:${String(current.id)}:${String(current.recovery_cycle)}:${String(current.recovery_attempts)}:${generation}`;
      const previous = await trx('billing_jobs').where({ job_id: identity() }).first();
      if (previous?.status === 'failed') {
        // Dispatch exhaustion is visible and requires an operator; never silently reset its budget.
        await trx('billing_provider_events').where({ id: current.id }).update({ recovery_enabled: false,
          processing_status: 'failed', error_message: 'Recovery dispatch attempts exhausted; operator replay required.' });
        return;
      }
      if (previous && previous.status !== 'completed') return;
      if (previous?.status === 'completed') {
        generation += 1;
        await trx('billing_provider_events').where({ id: current.id }).update({ recovery_dispatch_generation: generation });
      }
      await new JobDao(trx).enqueue(configService.getString('jobs.queue.name'), {
        jobId: identity(), jobType: 'provider-events.recover', payload: { providerEventRowId: Number(current.id) },
        runAfter: dateValue(current.next_attempt_at) ?? await new WorkLeaseDao(trx).now(), maxAttempts: 5
      });
    };
    if (this.db.isTransaction) await accept(this.db);
    else await this.db.transaction(accept);
  }

  listAttempts(providerEventRowId: number): Promise<Record<string, unknown>[]> {
    return this.db('billing_provider_event_attempts').where({ provider_event_id: providerEventRowId }).orderBy('started_at', 'desc');
  }
}


function dateValue(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(typeof value === 'number' ? value : String(value));
}
