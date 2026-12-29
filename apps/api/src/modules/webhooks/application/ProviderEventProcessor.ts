import type { MetricsService } from '../../../metrics/MetricsService.js';
import type { ProviderEventCheckpoint } from '../domain/ProviderEventCheckpoint.js';
import { GooglePlayPublisherError } from '../../google-play/domain/GooglePlayPublisher.js';
import { inject, injectable, optional } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { HttpError, badRequest, serviceUnavailable } from '../../../http/errors.js';
import type { ProviderEventRepository } from '../domain/ProviderEventRepository.js';
import type { ProviderEventExecutionContext } from '../domain/ProviderEventClaim.js';
import type { LeaseOptions } from '../../jobs/domain/WorkLease.js';
import { LeaseLostError } from '../../jobs/domain/WorkLease.js';
import { RenewableWork } from '../../jobs/application/RenewableWork.js';
import { AppleRenewalPending } from '../../apple/application/AppleRenewalPending.js';

@injectable()
export class ProviderEventProcessor {
  private readonly leases: RenewableWork;
  constructor(
    @inject(TYPES.ProviderEventRepository) private readonly events: ProviderEventRepository,
    @inject(TYPES.WorkLeaseOptions) options: LeaseOptions,
    @inject(TYPES.ProviderEventExecutionContext) private readonly context: ProviderEventExecutionContext,
    @inject(TYPES.MetricsService) @optional() private readonly metrics?: MetricsService,
    @inject(TYPES.ProviderEventCheckpoint) @optional() private readonly checkpoint?: ProviderEventCheckpoint
  ) { this.leases = new RenewableWork(options.renewalMs); }

  abort(): void { this.leases.abort(); }

  async process(id: number, provider: string, triggeredBy: string,
    operation: (row: Record<string, unknown>) => Promise<unknown>, throwOnFailure = false): Promise<void> {
    const row = await this.events.findById(id);
    if (!row || row.provider !== provider) badRequest('Provider event does not match its processor.');
    const manual = triggeredBy === 'admin' || triggeredBy.startsWith('admin.');
    const claim = await this.events.claim(id, triggeredBy, manual);
    if (!claim) {
      if (row.processing_status === 'processed' || (row.processing_status === 'failed' && !row.recovery_enabled) || Number(row.recovery_attempts) >= Number(row.recovery_max_attempts)) return;
      // Ingress already committed the event and recovery job atomically. A duplicate
      // need not make the provider retry while that durable owner/backoff is active.
      if (row.recovery_enabled && ['webhook', 'webhook.retry'].includes(triggeredBy)) return;
      serviceUnavailable('Provider event is awaiting processing ownership.', 'provider_event_busy');
    }
    try {
      const metadata = await this.leases.run(() => this.events.renew(claim), async signal => {
        await this.checkpoint?.beforeProviderEvent(claim);
        signal.throwIfAborted();
        const result = await this.context.run(claim, () => operation(claim.row), signal);
        signal.throwIfAborted();
        return result;
      });
      if (!await this.events.finish(claim, 'processed', metadata)) throw new LeaseLostError();
    } catch (error) {
      if (error instanceof LeaseLostError) {
        if (throwOnFailure) throw error;
        return;
      }
      const busy = error instanceof HttpError && error.code === 'google_play_operation_busy';
      const pending = provider === 'apple' && error instanceof AppleRenewalPending;
      const deferred = busy || pending;
      const metadata = deferred ? { outcome: pending ? 'waiting-for-period' : 'token-contention' } : undefined;
      const recorded = await this.events.finish(claim, deferred ? 'deferred' : 'failed', metadata, error, {
        terminal: isTerminalGoogleFailure(provider, error),
        retryAfterMs: pending ? error.retryAfterMs :
          error instanceof GooglePlayPublisherError ? error.retryAfterMs : undefined
      });
      if (recorded && !deferred) this.metrics?.recordWebhookEvent({ provider, eventType: String(claim.row.event_type), status: 'failed' });
      // A recorded Apple deferral has its own durable recovery job.
      if (throwOnFailure || busy || (pending && !recorded)) throw error;
    }
  }
}

function isTerminalGoogleFailure(provider: string, error: unknown): boolean {
  if (provider !== 'google_play') return false;
  if (error instanceof GooglePlayPublisherError) return !error.retryable;
  return error instanceof HttpError && Boolean(error.code?.startsWith('google_play_'))
    && !['google_play_operation_busy', 'google_play_purchase_not_known'].includes(error.code!);
}
