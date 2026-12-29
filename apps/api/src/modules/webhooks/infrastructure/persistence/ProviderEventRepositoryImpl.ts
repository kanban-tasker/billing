import type { ProviderEventClaim, ProviderEventOutcome, ProviderEventRetry } from '../../domain/ProviderEventClaim.js';
import { inject, injectable, optional } from 'inversify';
import type { ProviderEventRepository } from '../../domain/ProviderEventRepository.js';
import { TYPES } from '../../../../di/types.js';
import { parseJson } from '../../../../db/knex.js';
import { toIso } from '../../../shared/mappers.js';
import type { BillingActivityRepository } from '../../../billing-activity/domain/BillingActivityRepository.js';
import { ProviderEventDao } from './ProviderEventDao.js';
import type { ProviderEventCreateInput } from '../../application/ProviderEventDtos.js';
import { safeErrorMetadata } from '../../../../telemetry/SafeTelemetry.js';

@injectable()
export class ProviderEventRepositoryImpl implements ProviderEventRepository {
  constructor(
    @inject(TYPES.ProviderEventDao) private readonly dao: ProviderEventDao,
    @inject(TYPES.BillingActivityRepository) @optional() private readonly activity?: BillingActivityRepository
  ) {}

  async listRecent() {
    const rows = await this.dao.listRecent();
    return rows.map((row: any) => ({
      id: row.id,
      provider: row.provider,
      providerEventId: row.provider_event_id,
      eventType: row.event_type,
      processingStatus: row.processing_status,
      attemptCount: Number(row.attempt_count ?? 0),
      lastAttemptAt: row.last_attempt_at ? toIso(row.last_attempt_at) : null,
      lockedUntil: row.locked_until ? toIso(row.locked_until) : null,
      receivedAt: toIso(row.received_at),
      processedAt: row.processed_at ? toIso(row.processed_at) : null,
      errorMessage: row.error_message
    }));
  }

  listFailed(): Promise<Array<Record<string, unknown>>> {
    return this.dao.listFailed();
  }

  findById(id: number): Promise<Record<string, unknown> | undefined> {
    return this.dao.findById(id);
  }

  find(provider: string, providerEventId: string, providerEnvironment?: string): Promise<Record<string, unknown> | undefined> {
    return this.dao.find(provider, providerEventId, providerEnvironment);
  }

  create(input: ProviderEventCreateInput): Promise<number> {
    return this.dao.create(input);
  }

  claim(id: number, triggeredBy: string, manual: boolean): Promise<ProviderEventClaim | undefined> { return this.dao.claim(id, triggeredBy, manual); }
  renew(claim: ProviderEventClaim): Promise<boolean> { return this.dao.renew(claim); }
  recoverDue(providers: string[], limit: number): Promise<number> { return this.dao.recoverDue(providers, limit); }
  async finish(claim: ProviderEventClaim, status: ProviderEventOutcome, metadata?: unknown, error?: unknown, retry?: ProviderEventRetry): Promise<boolean> {
    const changed = await this.dao.finish(claim, status, metadata, error, retry);
    if (changed && status !== 'deferred') await this.recordWebhookActivity(claim.id, status, error === undefined ? undefined : JSON.stringify(safeErrorMetadata(error)));
    return changed;
  }

  async listAttempts(providerEventRowId: number): Promise<unknown[]> {
    const rows = await this.dao.listAttempts(providerEventRowId);
    return rows.map((row: any) => ({
      id: row.id,
      providerEventRowId: row.provider_event_id,
      triggeredBy: row.triggered_by,
      status: row.status,
      startedAt: toIso(row.started_at),
      completedAt: row.completed_at ? toIso(row.completed_at) : null,
      errorMessage: row.error_message,
      metadata: parseJson(row.metadata_json, {})
    }));
  }

  private async recordWebhookActivity(id: number, status: 'processed' | 'failed', errorMessage?: string): Promise<void> {
    if (!this.activity) return;
    const row = await this.dao.findById(id);
    if (!row) return;
    await this.activity.record({
      dedupeKey: `${String(row.provider)}:webhook:${String(row.provider_event_id)}:${status}`,
      provider: row.provider as never,
      activityType: 'webhook',
      eventType: String(row.event_type),
      title: `${String(row.event_type)} webhook ${status}`,
      summary: errorMessage ?? `Provider webhook ${status}.`,
      status,
      severity: status === 'failed' ? 'error' : 'info',
      providerResourceId: String(row.provider_event_id),
      relatedResourceType: 'provider_event',
      relatedResourceId: id,
      occurredAt: row.processed_at ? new Date(toIso(row.processed_at)) : new Date(),
      metadata: {
        providerEventId: row.provider_event_id,
        eventType: row.event_type,
        errorMessage
      }
    });
  }
}
