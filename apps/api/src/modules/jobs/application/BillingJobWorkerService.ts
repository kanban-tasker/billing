import { AppleRenewalPending } from '../../apple/application/AppleRenewalPending.js';
import type { SubscriptionActionService } from '../../subscription-actions/application/SubscriptionActionService.js';
import type { AccountDeletionJobService } from '../../accounts/application/AccountDeletionJobService.js';
import type { RefundService } from '../../refunds/application/RefundService.js';
import type { CheckoutCreationService } from '../../checkout/application/CheckoutCreationService.js';
import type { AppleReconciliationService } from '../../apple/application/AppleReconciliationService.js';
import type { JobExecutionContext } from '../domain/JobExecutionContext.js';
import type { JobProcessingCheckpoint } from '../domain/JobProcessingCheckpoint.js';
import type { RateLimitCleanup } from '../domain/RateLimitCleanup.js';
import { ProviderEventRecoveryService } from '../../webhooks/application/ProviderEventRecoveryService.js';
import { RenewableWork } from './RenewableWork.js';
import { LeaseLostError } from '../domain/WorkLease.js';
import { randomUUID } from 'node:crypto';
import { inject, injectable, optional } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { HttpError } from '../../../http/errors.js';
import type { LoggerService } from '../../../logging/LoggerService.js';
import { safeErrorMetadata } from '../../../telemetry/SafeTelemetry.js';
import type { CheckoutMaintenanceService } from '../../checkout-maintenance/application/CheckoutMaintenanceService.js';
import { ProductEventService } from '../../product-events/application/ProductEventService.js';
import type { ReconciliationService } from '../../reconciliation/application/ReconciliationService.js';
import { UsageOutboxService } from '../../usage/application/UsageOutboxService.js';
import { UsageService } from '../../usage/application/UsageService.js';
import type { JobQueue, BillingJob, ClaimedBillingJob } from '../domain/JobQueue.js';
import { GooglePlayPurchaseService } from '../../google-play/application/GooglePlayPurchaseService.js';
import { GooglePlayReconciliationService } from '../../google-play/application/GooglePlayReconciliationService.js';
import { GooglePlayPublisherError } from '../../google-play/domain/GooglePlayPublisher.js';
import type { ReviewAccessExpirationService } from '../../review-access/application/ReviewAccessExpirationService.js';

@injectable()
export class BillingJobWorkerService {
  private timer: NodeJS.Timeout | null = null;
  private readonly workerId = `billing-api-${randomUUID()}`;
  private running = false;
  private retryBackoffMs = 5000;
  private leases = new RenewableWork(30_000);
  private activeTick: Promise<void> | null = null;
  private stopping = false;

  constructor(
    @inject(TYPES.JobQueue) private readonly jobs: JobQueue,
    @inject(TYPES.ReconciliationService) private readonly reconciliation: ReconciliationService,
    @inject(TYPES.CheckoutMaintenanceService) private readonly checkoutMaintenance: CheckoutMaintenanceService,
    @inject(TYPES.ProductEventService) private readonly productEvents: ProductEventService,
    @inject(TYPES.UsageService) private readonly usage: UsageService,
    @inject(TYPES.UsageOutboxService) private readonly usageOutbox: UsageOutboxService,
    @inject(TYPES.LoggerService) private readonly logger: LoggerService,
    @inject(TYPES.GooglePlayPurchaseService)
    @optional()
    private readonly googlePlayPurchases?: GooglePlayPurchaseService,
    @inject(TYPES.GooglePlayReconciliationService)
    @optional()
    private readonly googlePlayReconciliation?: GooglePlayReconciliationService,
    @inject(TYPES.ReviewAccessExpirationService)
    @optional()
    private readonly reviewAccessExpiration?: ReviewAccessExpirationService,
    @inject(TYPES.ProviderEventRecoveryService)
    @optional()
    private readonly providerRecovery?: ProviderEventRecoveryService,
    @inject(TYPES.JobExecutionContext) @optional() private readonly execution?: JobExecutionContext,
    @inject(TYPES.CheckoutCreationService) @optional() private readonly checkoutCreation?: CheckoutCreationService,
    @inject(TYPES.RefundService) @optional() private readonly refundRecovery?: RefundService,
    @inject(TYPES.SubscriptionActionService)
    @optional()
    private readonly subscriptionRecovery?: SubscriptionActionService,
    @inject(TYPES.JobProcessingCheckpoint) @optional() private readonly checkpoint?: JobProcessingCheckpoint,
    @inject(TYPES.AccountDeletionJobService) @optional() private readonly accountDeletion?: AccountDeletionJobService,
    @inject(TYPES.RateLimitCleanup) @optional() private readonly rateLimitCleanup?: RateLimitCleanup,
    @inject(TYPES.AppleReconciliationService) @optional() private readonly appleReconciliation?: AppleReconciliationService
  ) {}

  start(
    input:
      | number
      | {
          pollIntervalMs: number;
          concurrency?: number | undefined;
          retryBackoffMs?: number | undefined;
          leaseRenewalMs?: number | undefined;
        }
  ): void {
    this.stop();
    this.stopping = false;
    this.usageOutbox.start();
    const options = typeof input === 'number' ? { pollIntervalMs: input } : input;
    this.retryBackoffMs = options.retryBackoffMs ?? 5000;
    this.leases = new RenewableWork(options.leaseRenewalMs ?? 30_000);
    this.timer = setInterval(() => {
      void this.runTick(options.concurrency ?? 5).catch((error) =>
        this.logger.error('Billing job worker tick failed.', {
          workerName: 'billing-job-worker',
          operation: 'tick',
          outcome: 'failed',
          ...safeErrorMetadata(error)
        })
      );
    }, options.pollIntervalMs);
    void this.runTick(options.concurrency ?? 5).catch((error) =>
      this.logger.error('Billing job worker initial tick failed.', {
        workerName: 'billing-job-worker',
        operation: 'initial-tick',
        outcome: 'failed',
        ...safeErrorMetadata(error)
      })
    );
  }

  stop(): void {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async drain(timeoutMs = 30_000): Promise<void> {
    this.stop();
    this.productEvents.stop();
    this.usageOutbox.stop();
    let timer: NodeJS.Timeout | undefined;

    try {
      await Promise.race([
        this.activeTick,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.leases.abort();
            this.productEvents.abort();
            this.usageOutbox.abort();
            this.accountDeletion?.abort();
            resolve();
          }, timeoutMs);
        })
      ]);
    } catch (error) {
      this.logger.error('Billing job worker tick failed while draining.', {
        workerName: 'billing-job-worker',
        operation: 'drain',
        outcome: 'failed',
        ...safeErrorMetadata(error)
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private runTick(limit: number): Promise<void> {
    if (this.activeTick) return this.activeTick;
    this.activeTick = this.tick(limit).finally(() => {
      this.activeTick = null;
    });
    return this.activeTick;
  }

  async tickOnce(limit = 5): Promise<void> {
    await this.runTick(limit);
  }

  private async tick(limit = 5): Promise<void> {
    if (this.running || this.stopping) return;
    this.running = true;
    try {
      if (this.stopping) return;
      const jobs = await this.jobs.claimDue(this.workerId, limit);
      const outcomes = await Promise.allSettled(jobs.map((job) => this.processClaimedJob(job)));
      const failure = outcomes.find((outcome) => outcome.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
      if (this.stopping) return;
      await this.productEvents.deliverDue(this.workerId);
      if (!this.stopping) await this.usageOutbox.poll();
    } finally {
      this.running = false;
    }
  }

  private async processClaimedJob(job: ClaimedBillingJob): Promise<void> {
    try {
      await this.leases.run(
        () => this.jobs.renew(job),
        async (signal) => {
          signal.throwIfAborted();

          await this.checkpoint?.beforeJob(job, signal);

          signal.throwIfAborted();

          await (this.execution ? this.execution.run(job, () => this.process(job, signal), signal) : this.process(job, signal));

          signal.throwIfAborted();
        }
      );

      if (!(await this.jobs.complete(job)))
        throw new LeaseLostError();
    } catch (error) {
      if (error instanceof LeaseLostError) {
        this.logger.warn('Job ownership was lost; the current owner controls recovery.', {
          jobType: job.jobType,
          outcome: 'lease-lost'
        });
        return;
      }
      if (job.jobType === 'apple.subscription-status' && error instanceof AppleRenewalPending) {
        // A signed renewal can arrive before its start. Wait for that boundary
        // without exhausting the retry budget or issuing credits early.
        await this.jobs.defer(job, new Date(Date.now() + Math.min(error.retryAfterMs, 300_000)));
        return;
      }
      const directive = retryDirective(error);
      const retryAt = nextRunAt(job.attempts, this.retryBackoffMs, directive);
      if (directive.deferred) {
        this.logger.info('Billing job deferred because processing ownership is unavailable.', {
          jobType: job.jobType,
          operation: 'google-play-job',
          outcome: 'deferred',
          reason: 'token-contention',
          attempt: job.attempts
        });
        await this.jobs.defer(job, retryAt);
        return;
      }
      if (await this.jobs.fail(job, error, retryAt, directive.permanent)) {
        this.logRecordedFailure(job, error, directive.permanent || job.attempts >= job.maxAttempts);
      }
    }
  }

  private logRecordedFailure(job: BillingJob, error: unknown, terminal: boolean): void {
    try {
      this.logger.error('Billing job failure recorded.', {
        workerName: 'billing-job-worker', operation: 'job-processing',
        jobRecordId: job.id, jobType: job.jobType, attemptCount: job.attempts,
        outcome: terminal ? 'terminal-failure' : 'retrying', ...safeErrorMetadata(error)
      });
    } catch {
      // The owned failure is already persisted; telemetry must not change its retry behavior.
    }
  }

  private async process(job: BillingJob, signal: AbortSignal): Promise<void> {
    if (job.jobType === 'rate-limits.cleanup') {
      await this.rateLimitCleanup?.cleanup(signal);
      return;
    }
    if (job.jobType === 'account-deletion.sweep') {
      await this.accountDeletion?.sweep();

      return;
    }

    if (job.jobType === 'account-deletion.recover') {
      const identity = deletionIdentity(job.payload);

      if (!this.accountDeletion)
        throw new Error('Account deletion recovery is not configured.');

      await this.accountDeletion.process(identity, signal);

      return;
    }

    if (job.jobType === 'provider-events.sweep') {
      await this.providerRecovery?.sweep();
      return;
    }
    if (job.jobType === 'review-access.expire') {
      await this.reviewAccessExpiration?.processDue();
      return;
    }
    if (job.jobType === 'subscription-action.recover') {
      const id = (job.payload as { operationId?: unknown }).operationId;
      if (typeof id !== 'string' || !this.subscriptionRecovery)
        throw new Error('Subscription recovery job is invalid.');
      await this.subscriptionRecovery.recover(id);
      return;
    }
    if (job.jobType === 'refund.recover') {
      const id = (job.payload as { operationId?: unknown }).operationId;
      if (typeof id !== 'string' || !this.refundRecovery) throw new Error('Refund recovery job is invalid.');
      await this.refundRecovery.recover(id);
      return;
    }
    if (job.jobType === 'checkout.create.recover') {
      const id = Number((job.payload as { checkoutId?: unknown }).checkoutId);
      if (!Number.isSafeInteger(id) || id <= 0 || !this.checkoutCreation)
        throw new Error('Checkout recovery job is invalid.');
      await this.checkoutCreation.recover(id);
      return;
    }
    if (['review-access.finalize-expiry', 'review-access.finalize-revocation'].includes(job.jobType)) {
      const grantId = Number((job.payload as { grantId?: unknown }).grantId);
      if (!Number.isSafeInteger(grantId) || grantId <= 0 || !this.reviewAccessExpiration) {
        throw new Error('Review access recovery job is invalid.');
      }
      await this.reviewAccessExpiration.recoverGrant(grantId);
      return;
    }
    if (job.jobType === 'provider-events.recover') {
      const id = Number((job.payload as { providerEventRowId?: unknown }).providerEventRowId);
      if (!Number.isSafeInteger(id) || id <= 0 || !this.providerRecovery)
        throw new Error('Provider event recovery job is invalid.');
      await this.providerRecovery.process(id);
      return;
    }
    if (job.jobType === 'reconciliation.run') {
      const payload = job.payload as { provider?: 'stripe' | 'paypal' | 'apple' };
      await this.reconciliation.run({ provider: payload.provider ?? 'stripe', repair: false });
      return;
    }
    if (job.jobType === 'checkout-maintenance.mark-expired') {
      await this.checkoutMaintenance.markExpiredCandidates();
      return;
    }
    if (job.jobType === 'usage.reservations.expire') {
      await this.usage.expireStaleReservations();
      return;
    }
    if (job.jobType === 'usage.outbox.export') {
      await this.usageOutbox.exportDue(undefined, signal);
      return;
    }
    if (job.jobType === 'product-events.deliver') {
      // Wake-up jobs are latency hints. The tick-level sweep below is the
      // durable authority and deliberately runs only once per worker tick.
      return;
    }
    if (job.jobType === 'google-play.rtdn.process') {
      const providerEventRowId = Number((job.payload as { providerEventRowId?: unknown }).providerEventRowId);
      if (!Number.isInteger(providerEventRowId) || providerEventRowId <= 0)
        throw new Error('Google Play RTDN job is missing providerEventRowId.');
      await this.requireGoogleReconciliation().processRtdn(providerEventRowId);
      return;
    }
    if (job.jobType === 'google-play.finalize') {
      const purchaseTokenHash = tokenHash(job.payload);
      await this.requireGooglePurchases().finalize(purchaseTokenHash);
      return;
    }
    if (job.jobType === 'apple.reconcile' || job.jobType === 'apple.subscription-status') {
      if (!this.appleReconciliation) throw new Error('Apple reconciliation service is not configured.');
      if (job.jobType === 'apple.reconcile') await this.appleReconciliation.enqueueDue(signal);
      else await this.appleReconciliation.check(job, signal);
      return;
    }
    if (job.jobType === 'google-play.reconcile') {
      await this.reconcileGooglePlayAndRecoverFinalizations();
      return;
    }
    if (job.jobType === 'google-play.voided-purchases') {
      await this.requireGoogleReconciliation().sweepVoidedPurchases();
      return;
    }
    throw new Error(`Unsupported billing job type: ${job.jobType}`);
  }

  private requireGooglePurchases(): GooglePlayPurchaseService {
    if (!this.googlePlayPurchases) throw new Error('Google Play purchase service is not configured.');
    return this.googlePlayPurchases;
  }

  private requireGoogleReconciliation(): GooglePlayReconciliationService {
    if (!this.googlePlayReconciliation) throw new Error('Google Play reconciliation service is not configured.');
    return this.googlePlayReconciliation;
  }

  private async reconcileGooglePlayAndRecoverFinalizations(): Promise<void> {
    const reconciliation = this.requireGoogleReconciliation();
    let reconciliationError: unknown;
    try {
      await reconciliation.reconcileDue();
    } catch (error) {
      reconciliationError = error;
    }
    await reconciliation.recoverFinalizations();
    if (reconciliationError) throw reconciliationError;
  }
}

function nextRunAt(attempts: number, retryBackoffMs: number, directive: RetryDirective): Date {
  const exponent = Math.max(0, attempts - 1);
  const delay = Math.min(300_000, retryBackoffMs * 2 ** exponent);
  const retryAfter = Math.min(86_400_000, Math.max(0, directive.retryAfterMs ?? 0));
  const minimumDelay = Math.max(delay, retryAfter);

  if (!directive.googlePlay || directive.permanent)
    return new Date(Date.now() + minimumDelay);

  const jitter = Math.floor(minimumDelay * 0.2 * Math.random());
  return new Date(Date.now() + minimumDelay + jitter);
}

interface RetryDirective {
  googlePlay: boolean;
  permanent: boolean;
  deferred: boolean;
  retryAfterMs?: number | undefined;
}

function retryDirective(error: unknown): RetryDirective {
  if (error instanceof HttpError && error.code === 'account_deletion_in_progress')
    return {
      googlePlay: false,
      permanent: false,
      deferred: true,
      retryAfterMs: (error.retryAfterSeconds ?? 30) * 1000
    };

  if (error instanceof HttpError && ['provider_event_busy', 'billing_operation_in_progress'].includes(error.code ?? ''))
    return { googlePlay: false, permanent: false, deferred: true };
  if (
    error instanceof HttpError &&
    ['billing_operation_attention', 'billing_account_changed'].includes(error.code ?? '')
  ) {
    return { googlePlay: false, permanent: true, deferred: false };
  }
  if (error instanceof GooglePlayPublisherError) {
    return { googlePlay: true, permanent: !error.retryable, deferred: false, retryAfterMs: error.retryAfterMs };
  }
  if (error instanceof HttpError && error.code?.startsWith('google_play_')) {
    const retryableCodes = new Set(['google_play_purchase_not_known', 'google_play_operation_busy']);
    return {
      googlePlay: true,
      permanent: !retryableCodes.has(error.code),
      deferred: error.code === 'google_play_operation_busy'
    };
  }
  return { googlePlay: false, permanent: false, deferred: false };
}

function deletionIdentity(payload: unknown): { productCode: string; accountId: string; operationId: string } {
  if (!payload || typeof payload !== 'object')
    throw new Error('Account deletion recovery identity is invalid.');

  const value = payload as Record<string, unknown>;

  if (typeof value.productCode !== 'string' || !value.productCode || value.productCode.length > 120 ||
    typeof value.accountId !== 'string' || !value.accountId || value.accountId.length > 240 ||
    typeof value.operationId !== 'string' || !/^[A-Za-z0-9._:-]{1,64}$/.test(value.operationId))
    throw new Error('Account deletion recovery identity is invalid.');

  return { productCode: value.productCode, accountId: value.accountId, operationId: value.operationId };
}

function tokenHash(payload: unknown): string {
  const value =
    payload && typeof payload === 'object' && 'purchaseTokenHash' in payload ? String(payload.purchaseTokenHash) : '';
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('Google Play job is missing a valid purchaseTokenHash.');
  return value;
}
