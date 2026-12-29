import { randomUUID } from 'node:crypto';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { LoggerService } from '../../../logging/LoggerService.js';
import { safeErrorMetadata } from '../../../telemetry/SafeTelemetry.js';
import { RenewableWork } from '../../jobs/application/RenewableWork.js';
import { LeaseLostError, type LeaseOptions } from '../../jobs/domain/WorkLease.js';
import { UsageExportError } from '../domain/UsageExportError.js';
import type { UsageExportClaim } from '../domain/UsageExportClaim.js';
import type { UsageMeteringSink } from '../domain/UsageMeteringSink.js';
import type { UsageRepository } from '../domain/UsageRepository.js';
import type { UsageOptions } from './UsageOptions.js';

interface ExportResult {
  exported: number;
  failed: number;
}

@injectable()
export class UsageOutboxService {
  private readonly owner = `usage-export-${randomUUID()}`;
  private readonly leases: RenewableWork;
  private stopping = false;
  private active: Promise<ExportResult> | undefined;
  private nextPollAt = 0;

  constructor(
    @inject(TYPES.UsageRepository) private readonly usage: UsageRepository,
    @inject(TYPES.UsageMeteringSink) private readonly sink: UsageMeteringSink,
    @inject(TYPES.UsageOptions) private readonly options: UsageOptions,
    @inject(TYPES.LoggerService) private readonly logger: LoggerService,
    @inject(TYPES.WorkLeaseOptions) leaseOptions: LeaseOptions
  ) {
    this.leases = new RenewableWork(leaseOptions.renewalMs);
  }

  start(): void {
    this.stopping = false;
  }

  stop(): void {
    this.stopping = true;
  }

  abort(): void {
    this.stop();
    this.leases.abort();
  }

  async poll(): Promise<void> {
    if (Date.now() < this.nextPollAt) return;
    await this.exportDue();
  }

  exportDue(limit = this.options.metronomeIngestBatchSize, signal?: AbortSignal): Promise<ExportResult> {
    if (this.active) return this.active;
    if (!this.options.enabled || this.stopping || this.sink.sink !== 'metronome') {
      return Promise.resolve({ exported: 0, failed: 0 });
    }
    this.active = this.exportBatch(limit, signal).finally(() => {
      this.nextPollAt = Date.now() + this.options.metronomeFlushIntervalMs;
      this.active = undefined;
    });
    return this.active;
  }

  private async exportBatch(limit: number, signal?: AbortSignal): Promise<ExportResult> {
    const result = { exported: 0, failed: 0 };
    const deadline = Date.now() + 30_000;
    for (let index = 0; index < limit && !this.stopping && Date.now() < deadline; index++) {
      if (signal?.aborted) break;
      const [row] = await this.usage.claimOutbox('metronome', 1, this.owner);
      if (!row) break;
      try {
        await this.exportOwned(row, deadline, signal);
        if (!(await this.usage.markOutboxExported(row))) throw new LeaseLostError();
        result.exported += 1;
      } catch (error) {
        result.failed += 1;
        if (error instanceof LeaseLostError) {
          this.logger.warn('Usage export ownership was lost; recovery belongs to the current owner.', {
            usageEventId: row.event.id,
            outcome: 'lease-lost'
          });
          break;
        }
        if (!(await this.recordFailure(row, error))) break;
      }
    }
    return result;
  }

  private async exportOwned(row: UsageExportClaim, deadline: number, parent?: AbortSignal): Promise<void> {
    await this.leases.run(
      () => this.usage.renewOutbox(row),
      async (leaseSignal) => {
        if (this.stopping) throw new UsageExportError(true);
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new UsageExportError(true);
        const timeout = AbortSignal.timeout(Math.min(20_000, remaining));
        const signal = AbortSignal.any([leaseSignal, timeout, ...(parent ? [parent] : [])]);
        signal.throwIfAborted();
        await this.sink.exportEvent(row.event, signal);
        signal.throwIfAborted();
      }
    );
  }

  private async recordFailure(row: UsageExportClaim, error: unknown): Promise<boolean> {
    const retryable = !(error instanceof UsageExportError) || error.retryable;
    const backoff = Math.min(15 * 60_000, this.options.retryBackoffMs * 2 ** Math.min(30, row.outbox.attempts));
    const retryAfter = error instanceof UsageExportError ? error.retryAfterMs : 0;
    const nextAttempt = new Date(Date.now() + Math.max(backoff, retryAfter));
    const updated = await this.usage.markOutboxFailed(row, error, retryable, nextAttempt);
    this.logger.warn('Metronome usage export failed.', {
      usageEventId: row.event.id,
      retryable,
      outcome: updated ? 'failed' : 'lease-lost',
      attemptCount: row.outbox.attempts,
      ...safeErrorMetadata(error)
    });
    return updated;
  }
}
