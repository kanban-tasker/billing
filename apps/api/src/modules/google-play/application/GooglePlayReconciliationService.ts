import { ProviderEventProcessor } from '../../webhooks/application/ProviderEventProcessor.js';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { parseJson } from '../../../db/knex.js';
import { badRequest, HttpError } from '../../../http/errors.js';
import type { LoggerService } from '../../../logging/LoggerService.js';
import { safeErrorMetadata } from '../../../telemetry/SafeTelemetry.js';
import type { EntitlementGrantRepository } from '../../entitlement-grants/domain/EntitlementGrantRepository.js';
import type { JobQueue } from '../../jobs/domain/JobQueue.js';
import type { PurchaseRepository } from '../../purchases/domain/PurchaseRepository.js';
import type { SubscriptionRepository } from '../../subscriptions/domain/SubscriptionRepository.js';
import { TimelineService } from '../../timeline/application/TimelineService.js';
import { UsageService } from '../../usage/application/UsageService.js';
import type { ProviderEventRepository } from '../../webhooks/domain/ProviderEventRepository.js';
import type {
  GooglePlayPurchaseTokenRecord,
  GooglePlayPurchaseTokenRepository
} from '../domain/GooglePlayPurchaseTokenRepository.js';
import type { GooglePlayPublisher } from '../domain/GooglePlayPublisher.js';
import { GooglePlayPublisherError, requireSubscriptionOrder } from '../domain/GooglePlayPublisher.js';
import type { GooglePlayOptions } from '../domain/GooglePlayOptions.js';
import type { GooglePlayTokenHasher } from '../domain/GooglePlayTokenHasher.js';
import { GooglePlayPurchaseService, googlePlaySubscriptionStatus, verifiedOrderHash } from './GooglePlayPurchaseService.js';
import { GooglePlayReconciliationFailurePolicy } from './GooglePlayReconciliationFailurePolicy.js';

// Google subscription tokens are queryable until 60 days after expiration.
// https://developer.android.com/google/play/billing/lifecycle/subscriptions
const EXPIRED_SUBSCRIPTION_QUERY_WINDOW_MS = 60 * 24 * 60 * 60_000;

@injectable()
export class GooglePlayReconciliationService {
  constructor(
    @inject(TYPES.GooglePlayPurchaseService) private readonly purchaseService: GooglePlayPurchaseService,
    @inject(TYPES.GooglePlayPurchaseTokenRepository) private readonly tokens: GooglePlayPurchaseTokenRepository,
    @inject(TYPES.GooglePlayTokenHasher) private readonly hasher: GooglePlayTokenHasher,
    @inject(TYPES.GooglePlayPublisher) private readonly publisher: GooglePlayPublisher,
    @inject(TYPES.ProviderEventRepository) private readonly events: ProviderEventRepository,
    @inject(TYPES.SubscriptionRepository) private readonly subscriptions: SubscriptionRepository,
    @inject(TYPES.PurchaseRepository) private readonly purchases: PurchaseRepository,
    @inject(TYPES.EntitlementGrantRepository) private readonly grants: EntitlementGrantRepository,
    @inject(TYPES.UsageService) private readonly usage: UsageService,
    @inject(TYPES.TimelineService) private readonly timeline: TimelineService,
    @inject(TYPES.JobQueue) private readonly jobs: JobQueue,
    @inject(TYPES.LoggerService) private readonly logger: LoggerService,
    @inject(TYPES.GooglePlayOptions) private readonly options: GooglePlayOptions,
    @inject(TYPES.ProviderEventProcessor) private readonly processor: ProviderEventProcessor
  ) {}

  async processRtdn(id: number, triggeredBy = 'job'): Promise<void> {
    await this.processor.process(
      id,
      'google_play',
      triggeredBy,
      async (row) => {
        if (String(row.event_type) === 'test_notification') return { linked: false, testNotification: true };
        const payload = parseJson<Record<string, unknown>>(row.payload_json, {});
        const purchaseTokenHash = String(payload.purchaseTokenHash ?? '');
        if (!/^[a-f0-9]{64}$/.test(purchaseTokenHash))
          badRequest('Stored Google Play event is missing its token hash.');
        try {
          const linked = isVoidedEventType(String(row.event_type))
            ? await this.processVoidedRtdn(purchaseTokenHash, payload)
            : await this.purchaseService.reconcileToken(purchaseTokenHash);
          return { linked };
        } catch (error) {
          if (error instanceof HttpError && error.code === 'test_purchase_not_authorized')
            return { linked: false, outcome: 'test_purchase_not_authorized' };
          throw error;
        }
      },
      true
    );
  }

  async reprocessFailed(): Promise<number> {
    const failed = await this.events.listFailed();
    let processed = 0;
    for (const row of failed) {
      if (row.provider !== 'google_play') continue;
      await this.processRtdn(Number(row.id), 'admin.bulk');
      processed += 1;
    }
    return processed;
  }

  async reconcileDue(): Promise<{ checked: number; failed: number }> {
    const records = await this.tokens.listForReconciliation(
      this.options.reconciliation.batchSize,
      new Date(Date.now() - EXPIRED_SUBSCRIPTION_QUERY_WINDOW_MS)
    );
    let failed = 0;
    for (const record of records) {
      try {
        await this.purchaseService.reconcileToken(record.purchaseTokenHash);
      } catch (error) {
        const current = await this.tokens.findByHash(record.purchaseTokenHash);
        if (current?.reconciliationStatus === 'quarantined') continue;
        const now = new Date();
        const retry = GooglePlayReconciliationFailurePolicy.retry(error, record.reconciliationAttempts, now);
        await this.tokens.scheduleReconciliationRetry(record.purchaseTokenHash, retry.nextAttemptAt, retry.errorCode);
        failed += 1;
        this.logReconciliationFailure(record, error, retry.nextAttemptAt.getTime() - now.getTime());
      }
    }
    if (failed > 0) throw new Error(`Google Play reconciliation failed for ${failed} of ${records.length} purchases.`);
    return { checked: records.length, failed };
  }

  private logReconciliationFailure(record: GooglePlayPurchaseTokenRecord, error: unknown, retryDelayMs: number): void {
    try {
      this.logger.warn('Google Play purchase reconciliation failed.', {
        provider: 'google_play',
        purchaseRecordId: record.id,
        attemptCount: record.reconciliationAttempts + 1,
        operation: 'google-play-reconcile',
        stage: 'purchase-reconciliation',
        outcome: 'failed',
        retryDelayMs,
        statusCode: error instanceof GooglePlayPublisherError ? error.httpStatus : undefined,
        ...safeErrorMetadata(error)
      });
    } catch {
      // Retry state is already durable; a telemetry failure must not stop sibling records.
    }
  }

  async recoverFinalizations(): Promise<number> {
    const records = await this.tokens.listPendingFinalization(this.options.reconciliation.batchSize);
    for (const record of records) {
      await this.jobs.enqueue({
        jobType: 'google-play.finalize',
        jobId: `google-play:finalize:recovery:${record.purchaseTokenHash}:${record.finalizationAttempts + 1}`,
        payload: { purchaseTokenHash: record.purchaseTokenHash },
        maxAttempts: 12
      });
    }
    return records.length;
  }

  async sweepVoidedPurchases(): Promise<{ checked: number; applied: number; failed: number }> {
    const lookbackMs = this.options.reconciliation.voidedLookbackHours * 60 * 60_000;
    const startedAt = Date.now();
    const packageName = this.options.packageName;
    const previous = await this.tokens.lastVoidSweep(packageName);
    const earliestAvailable = startedAt - 30 * 24 * 60 * 60_000;
    const start = Math.min(startedAt - lookbackMs, previous ?? earliestAvailable);
    if (previous !== null && previous < earliestAvailable) {
      this.logger.warn('Google Play void history exceeded 30 days; reconcile the older gap against order records.', {
        operation: 'google-play-voided-sweep', durationMs: earliestAvailable - previous
      });
    }
    const voided = await this.publisher.listVoidedPurchases({
      packageName,
      ...(start > earliestAvailable ? { startTime: new Date(start) } : {})
    });
    let applied = 0;
    let failed = 0;
    for (const purchase of voided) {
      const record = await this.tokens.storeToken({
        purchaseToken: purchase.purchaseToken,
        packageName: this.options.packageName,
        productId: null,
        productType: null
      });
      const orderIdHash = this.hasher.hash(purchase.orderId);
      try {
        if (
          await this.applyVoid(
            record.purchaseTokenHash,
            orderIdHash,
            purchase.voidedAt,
            `reason:${purchase.reason};source:${purchase.source};quantity:${purchase.quantity}`,
            false
          )
        ) {
          applied += 1;
        }
      } catch (error) {
        failed += 1;
        await this.recordVoidedSweepFailure(record.purchaseTokenHash, orderIdHash, purchase.voidedAt, error);
        this.logger.warn('Google Play voided-purchase reconciliation failed.', {
          purchaseTokenHash: record.purchaseTokenHash,
          operation: 'google-play-voided-sweep',
          outcome: 'failed',
          ...safeErrorMetadata(error)
        });
      }
    }
    if (failed > 0) {
      throw new Error(`Google Play voided-purchase reconciliation failed for ${failed} of ${voided.length} purchases.`);
    }
    await this.tokens.advanceVoidSweep(packageName, startedAt);
    return { checked: voided.length, applied, failed };
  }

  private async processVoidedRtdn(purchaseTokenHash: string, payload: Record<string, unknown>): Promise<boolean> {
    if (!(await this.tokens.findByHash(purchaseTokenHash))) {
      badRequest('Google Play voided purchase is not known to Billing yet.', 'google_play_purchase_not_known');
    }
    const orderIdHash = String(payload.orderIdHash ?? '');
    if (!/^[a-f0-9]{64}$/.test(orderIdHash)) {
      badRequest('Stored Google Play void event is missing its order hash.');
    }
    return this.applyVoid(
      purchaseTokenHash,
      orderIdHash,
      dateOrNow(payload.eventTimeMillis),
      `refund:${String(payload.refundType ?? 'unknown')}`,
      true
    );
  }

  private async applyVoid(
    purchaseTokenHash: string,
    orderIdHash: string,
    voidedAt: Date,
    reason: string,
    requireKnown: boolean
  ): Promise<boolean> {
    return this.withTokenOperation(purchaseTokenHash, async () => {
      const record = await this.refreshAuthorityForVoid(purchaseTokenHash);
      if (!record) {
        if (requireKnown) {
          badRequest('Google Play voided purchase is not known to Billing yet.', 'google_play_purchase_not_known');
        }
        return false;
      }
      if (record.voidedAt && record.latestOrderIdHash === orderIdHash) {
        await this.repairPreviouslyRecordedOneTimeVoid(record, reason);
        return false;
      }
      if (record.productType === 'subscription' && record.latestOrderIdHash !== orderIdHash) {
        // Only an exact current-order match authorizes a subscription-wide cancellation.
        if (record.billingAccountId !== null && record.productCode) {
          const credits = await this.revokePeriodCredits(record, orderIdHash);
          if (!credits.grantId) {
            requireSubscriptionOrder(record.latestOrderIdHash);
            return false;
          }
          await this.appendVoidTimeline(record, orderIdHash, null, voidedAt, reason, credits.consumedAmount > 0);
          return !credits.alreadyRevoked;
        }
        if (record.latestOrderIdHash) return false;
      }
      if (!record.productType) {
        await this.tokens.markVoided(purchaseTokenHash, orderIdHash, voidedAt, reason);
        return true;
      }
      if (record.billingAccountId !== null && record.productCode) {
        if (record.productType === 'subscription') {
          await this.cancelVoidedSubscription(record, orderIdHash, voidedAt, reason);
        } else {
          await this.reviewVoidedPurchase(record, orderIdHash, voidedAt, reason);
        }
      }
      await this.tokens.markVoided(purchaseTokenHash, orderIdHash, voidedAt, reason);
      return true;
    });
  }

  private async refreshAuthorityForVoid(purchaseTokenHash: string): Promise<GooglePlayPurchaseTokenRecord | null> {
    const record = await this.tokens.findByHash(purchaseTokenHash);
    if (!record) return null;
    const purchaseToken = await this.tokens.readPurchaseToken(purchaseTokenHash);
    try {
      const snapshot = await this.publisher.getPurchase({
        packageName: record.packageName,
        productId: record.productId,
        productType: record.productType,
        purchaseToken
      });
      if (snapshot.productType === 'subscription' && record.billingAccountId !== null && !snapshot.latestOrderId) {
        if (googlePlaySubscriptionStatus(snapshot) === 'active' ||
            !/^SUBSCRIPTION_STATE_(EXPIRED|CANCELED|ON_HOLD|PAUSED|PENDING|PENDING_PURCHASE_CANCELED)$/.test(snapshot.rawProviderStatus)) {
          requireSubscriptionOrder(snapshot.latestOrderId);
        }
      }
      await this.tokens.storeToken({
        purchaseToken,
        packageName: record.packageName,
        productId: snapshot.productId,
        productType: snapshot.productType
      });
      return this.tokens.updateVerification({
        purchaseTokenHash,
        snapshot,
        linkedPurchaseTokenHash: snapshot.linkedPurchaseToken ? this.hasher.hash(snapshot.linkedPurchaseToken) : null,
        latestOrderIdHash: await verifiedOrderHash(record, snapshot, this.hasher, this.subscriptions),
        finalizationStatus: 'not_required'
      });
    } catch (error) {
      if (hasErrorCode(error, 'purchase_not_found')) return record;
      throw error;
    }
  }

  private async cancelVoidedSubscription(
    record: GooglePlayPurchaseTokenRecord,
    orderIdHash: string,
    voidedAt: Date,
    reason: string
  ): Promise<void> {
    const subscription = await this.subscriptions.findByProvider('google_play', record.purchaseTokenHash);
    const credits = await this.revokePeriodCredits(record, orderIdHash);
    if (!subscription) {
      if (credits.grantId) await this.appendVoidTimeline(record, orderIdHash, null, voidedAt, reason, credits.consumedAmount > 0);
      return;
    }
    await this.subscriptions.applyLifecycleTransition({
      subscription: {
        provider: 'google_play',
        providerSubscriptionId: record.purchaseTokenHash,
        billingAccountId: record.billingAccountId!,
        productCode: record.productCode!,
        planCode: String(subscription.planCode),
        status: 'canceled',
        currentPeriodEnd: voidedAt,
        cancelAtPeriodEnd: false,
        rawProviderStatus: `VOIDED:${reason}`,
        metadata: { voidedAt: voidedAt.toISOString(), reason },
        authoritative: true
      },
      sourceTransactionId: `voided:${orderIdHash}`
    });
    await this.appendVoidTimeline(record, orderIdHash, null, voidedAt, reason, credits.consumedAmount > 0);
  }

  private revokePeriodCredits(record: GooglePlayPurchaseTokenRecord, orderIdHash: string) {
    return this.usage.revokeUnspentSubscriptionCredits({
      productCode: record.productCode!,
      billingAccountId: record.billingAccountId!,
      provider: 'google_play',
      providerEnvironment: record.providerEnvironment ?? 'production',
      providerSubscriptionId: record.purchaseTokenHash,
      periodKey: orderIdHash,
      reason: 'Google Play voided this subscription period.'
    });
  }

  private async reviewVoidedPurchase(
    record: GooglePlayPurchaseTokenRecord,
    orderIdHash: string,
    voidedAt: Date,
    reason: string
  ): Promise<void> {
    const purchase = await this.purchases.findByProviderSession('google_play', record.purchaseTokenHash);
    if (!purchase) return;
    if (purchase.providerPaymentIntentId) {
      await this.purchases.applyLifecycleEvent({
        provider: 'google_play',
        providerEventId: `voided:${orderIdHash}`,
        providerObjectId: `voided:${orderIdHash}`,
        providerPaymentIntentId: purchase.providerPaymentIntentId,
        providerChargeId: null,
        lifecycleType: 'refund',
        eventType: 'GOOGLE_PLAY.VOIDED',
        status: 'succeeded',
        amount: purchase.amount,
        currency: purchase.currency,
        metadata: { voidedAt: voidedAt.toISOString(), reason }
      });
    }
    await this.grants.markForPurchase({
      purchaseId: purchase.id,
      status: 'manual_review',
      reason: `Google Play void: ${reason}`
    });
    const credits = await this.usage.revokeUnspentPurchaseCredits({
      productCode: record.productCode!,
      billingAccountId: record.billingAccountId!,
      provider: 'google_play',
      providerEnvironment: record.providerEnvironment ?? 'production',
      providerObjectId: record.purchaseTokenHash,
      reason: `Google Play void: ${reason}`
    });
    await this.appendVoidTimeline(record, orderIdHash, purchase.id, voidedAt, reason, credits.consumedAmount > 0);
  }

  private async repairPreviouslyRecordedOneTimeVoid(
    record: GooglePlayPurchaseTokenRecord,
    reason: string
  ): Promise<void> {
    if (record.productType !== 'one_time' || record.billingAccountId === null || !record.productCode) return;
    const purchase = await this.purchases.findByProviderSession('google_play', record.purchaseTokenHash);
    if (!purchase) return;
    await this.usage.revokeUnspentPurchaseCredits({
      productCode: record.productCode,
      billingAccountId: record.billingAccountId,
      provider: 'google_play',
      providerEnvironment: record.providerEnvironment ?? 'production',
      providerObjectId: record.purchaseTokenHash,
      reason: `Google Play void repair: ${reason}`
    });
  }

  private async appendVoidTimeline(
    record: GooglePlayPurchaseTokenRecord,
    orderIdHash: string,
    purchaseId: number | null,
    voidedAt: Date,
    reason: string,
    manualReview: boolean
  ): Promise<void> {
    await this.timeline.append({
      productCode: record.productCode!,
      billingAccountId: record.billingAccountId!,
      category: 'refund',
      eventType: 'google_play.purchase.voided',
      provider: 'google_play',
      deduplicationKey: `google-play:void:${record.id}:${orderIdHash}`,
      providerResourceId: purchaseId === null ? orderIdHash : record.purchaseTokenHash,
      relatedResourceType: purchaseId ? 'purchase' : 'subscription',
      relatedResourceId: purchaseId ?? record.purchaseTokenHash,
      severity: manualReview ? 'warning' : 'info',
      summary: manualReview
        ? 'Google Play purchase was voided after some credits were consumed; operator review is required.'
        : 'Google Play payment was voided and its remaining access or credits were revoked.',
      metadata: { voidedAt: voidedAt.toISOString(), reason, manualReview }
    });
  }

  private async recordVoidedSweepFailure(
    purchaseTokenHash: string,
    orderIdHash: string,
    voidedAt: Date,
    error: unknown
  ): Promise<void> {
    const providerEventId = `voided-sweep:${orderIdHash}`;
    const existing = await this.events.find('google_play', providerEventId);
    const providerEventRowId = existing
      ? Number(existing.id)
      : await this.events.create({
          provider: 'google_play',
          providerEventId,
          eventType: 'voided_purchase_reconciliation',
          payload: {
            purchaseTokenHash,
            orderIdHash,
            eventTimeMillis: voidedAt.toISOString(),
            refundType: 'voided-purchases-sweep'
          }
        });
    const code = safeErrorCode(error);
    try {
      await this.processor.process(providerEventRowId, 'google_play', 'scheduled.voided-purchases', async () => {
        throw new Error(code);
      });
    } catch (failure) {
      // The existing event owner or backoff retains the failure. Continue with sibling orders.
      if (!hasErrorCode(failure, 'provider_event_busy')) throw failure;
    }
  }

  private withTokenOperation<T>(purchaseTokenHash: string, operation: () => Promise<T>): Promise<T> {
    return this.tokens.runWithOperationLock(purchaseTokenHash, operation);
  }
}

function isVoidedEventType(value: string): boolean {
  return value === 'voided_purchase_notification' || value === 'voided_purchase_reconciliation';
}

function safeErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) return String(error.code).slice(0, 120);
  return 'google_play_processing_failed';
}

function hasErrorCode(error: unknown, expected: string): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === expected);
}

function dateOrNow(value: unknown): Date {
  if (typeof value === 'string') {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return new Date();
}
