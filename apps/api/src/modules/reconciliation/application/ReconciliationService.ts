import type { ReconciliationRunDto } from '@billing/types';
import type { ProviderReconciliationSnapshot } from '@billing/core';
import { inject, injectable, optional } from 'inversify';
import type { LoggerService } from '../../../logging/LoggerService.js';
import { safeErrorMetadata } from '../../../telemetry/SafeTelemetry.js';
import { TYPES } from '../../../di/types.js';
import { LeaseLostError } from '../../jobs/domain/WorkLease.js';
import type { BillingProviderRegistry } from '../../providers/domain/BillingProviderRegistry.js';
import type { TimelineService } from '../../timeline/application/TimelineService.js';
import type { ReconciliationCompletionInput, ReconciliationRepository } from '../domain/ReconciliationRepository.js';
import type { ReconciliationCreateInput } from './ReconciliationDtos.js';

function hasBillingMetadata(metadata: Record<string, unknown>): boolean {
  const directProductCode = metadata.product_code;
  const nested = metadata.metadata;
  const nestedProductCode = nested && typeof nested === 'object' && 'product_code' in nested
    ? (nested as Record<string, unknown>).product_code
    : undefined;
  const objectMetadata = metadata.object_metadata;
  const eventProductCode = objectMetadata && typeof objectMetadata === 'object' && 'product_code' in objectMetadata
    ? (objectMetadata as Record<string, unknown>).product_code
    : undefined;
  return typeof directProductCode === 'string' || typeof nestedProductCode === 'string' || typeof eventProductCode === 'string';
}

@injectable()
export class ReconciliationService {
  constructor(
    @inject(TYPES.ReconciliationRepository) private readonly reconciliation: ReconciliationRepository,
    @inject(TYPES.BillingProviderRegistry) private readonly providers: BillingProviderRegistry,
    @inject(TYPES.TimelineService) private readonly timeline: TimelineService,
    @inject(TYPES.LoggerService) @optional() private readonly logger?: LoggerService
  ) {}

  listRuns(): Promise<ReconciliationRunDto[]> {
    return this.reconciliation.listRuns();
  }

  listItems(runId: number) {
    return this.reconciliation.listItems(runId);
  }

  async run(input: ReconciliationCreateInput): Promise<ReconciliationRunDto> {
    const run = await this.reconciliation.createRun({ provider: input.provider, repair: Boolean(input.repair) });
    let summary: ReconciliationCompletionInput;
    let completed: ReconciliationRunDto;
    try {
      const provider = this.providers.getProvider(input.provider);
      const snapshots = await provider.listReconciliationSnapshots?.({ limit: 100 }) ?? [];
      summary = await this.checkSnapshots(run.id, input.provider, snapshots);
      completed = await this.reconciliation.completeRun(run.id, summary);
    } catch (error) {
      if (error instanceof LeaseLostError) throw error;
      // Persist the result under the live lease before emitting any timeline event.
      const failed = await this.reconciliation.failRun(run.id, error);
      this.logFailure(input.provider, error);

      await this.timeline.append({
        productCode: 'system',
        category: 'reconciliation',
        eventType: 'reconciliation.failed',
        provider: input.provider,
        severity: 'error',
        summary: `Reconciliation failed for ${input.provider}`,
        metadata: { error: error instanceof Error ? error.message : String(error) }
      });
      return failed;
    }
    await this.timeline.append({
      productCode: 'system',
      category: 'reconciliation',
      eventType: 'reconciliation.completed',
      provider: input.provider,
      severity: summary.driftCount > 0 ? 'warning' : 'info',
      summary: `Reconciliation completed for ${input.provider}: ${summary.driftCount} drift items`,
      metadata: completed
    });
    return completed;
  }

  private logFailure(provider: ReconciliationCreateInput['provider'], error: unknown): void {
    try {
      this.logger?.error('Billing reconciliation failed.', {
        operation: 'reconciliation', provider, outcome: 'failed', ...safeErrorMetadata(error)
      });
    } catch {
      // Optional telemetry must not prevent durable reconciliation failure handling.
    }
  }

  private async checkSnapshots(
    runId: number,
    provider: ReconciliationCreateInput['provider'],
    snapshots: ProviderReconciliationSnapshot[]
  ): Promise<ReconciliationCompletionInput> {
    const notIngestedProviderEvents = { count: 0, byEventType: Object.create(null) as Record<string, number> };
    const summary = { checkedCount: 0, driftCount: 0, repairedCount: 0, metadata: { notIngestedProviderEvents } };

    for (const snapshot of snapshots) {
      const localId = await this.reconciliation.localExists(provider, snapshot.resourceType, snapshot.providerResourceId);

      if (!localId && !hasBillingMetadata(snapshot.metadata)) continue;

      summary.checkedCount += 1;

      if (localId) continue;

      if (snapshot.resourceType === 'provider_event' && snapshot.localRecordExpectation === 'not_ingested') {
        const eventType = snapshot.status ?? 'unknown';

        notIngestedProviderEvents.count += 1;
        notIngestedProviderEvents.byEventType[eventType] = (notIngestedProviderEvents.byEventType[eventType] ?? 0) + 1;

        continue;
      }

      summary.driftCount += 1;

      await this.reconciliation.addItem({
        runId,
        provider,
        resourceType: snapshot.resourceType,
        providerResourceId: snapshot.providerResourceId,
        driftType: 'missing_local_record',
        actionTaken: 'detected',
        after: snapshot
      });
    }

    return summary;
  }
}
