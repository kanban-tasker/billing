import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { badRequest, serviceUnavailable } from '../../../http/errors.js';
import type { MetricsService } from '../../../metrics/MetricsService.js';
import type { JobQueue } from '../../jobs/domain/JobQueue.js';
import type { ProviderEventRepository } from '../../webhooks/domain/ProviderEventRepository.js';
import type { GooglePlayPurchaseTokenRepository } from '../domain/GooglePlayPurchaseTokenRepository.js';
import type { GooglePlayProductType } from '../domain/GooglePlayPublisher.js';
import type { GooglePlayRtdnAuthenticator } from '../domain/GooglePlayRtdnAuthenticator.js';
import type { GooglePlayOptions } from '../domain/GooglePlayOptions.js';
import type { GooglePlayTokenHasher } from '../domain/GooglePlayTokenHasher.js';

const DIRECT_VERIFICATION_GRACE_MS = 2_000;

export interface GooglePlayRtdnEnvelope {
  message?: {
    messageId?: string;
    publishTime?: string;
    data?: string;
  };
  subscription?: string;
}

@injectable()
export class GooglePlayRtdnService {
  constructor(
    @inject(TYPES.GooglePlayRtdnAuthenticator) private readonly authenticator: GooglePlayRtdnAuthenticator,
    @inject(TYPES.GooglePlayPurchaseTokenRepository) private readonly tokens: GooglePlayPurchaseTokenRepository,
    @inject(TYPES.GooglePlayTokenHasher) private readonly hasher: GooglePlayTokenHasher,
    @inject(TYPES.ProviderEventRepository) private readonly events: ProviderEventRepository,
    @inject(TYPES.JobQueue) private readonly jobs: JobQueue,
    @inject(TYPES.MetricsService) private readonly metrics: MetricsService,
    @inject(TYPES.GooglePlayOptions) private readonly options: GooglePlayOptions
  ) {}

  async receive(
    authorizationHeader: string | undefined,
    envelope: GooglePlayRtdnEnvelope
  ): Promise<{ duplicate: boolean }> {
    if (!this.options.enabled) {
      serviceUnavailable('Google Play Billing is not enabled.', 'google_play_disabled');
    }
    await this.authenticator.verify(authorizationHeader);
    const messageId = requiredText(envelope.message?.messageId, 'Pub/Sub messageId is required.');
    const notification = decodeNotification(envelope.message?.data);
    const packageName = requiredText(notification.packageName, 'Google Play notification packageName is required.');
    if (packageName !== this.options.packageName) {
      badRequest('Google Play notification packageName does not match this environment.');
    }
    const existing = await this.events.find('google_play', messageId);
    const stored = await this.storeToken(notification, packageName);
    const eventRowId = existing
      ? Number(existing.id)
      : await this.events.create({
          provider: 'google_play',
          providerEventId: messageId,
          eventType: notification.eventType,
          recoveryNotBefore: prefersForegroundVerification(notification) ? new Date(Date.now() + DIRECT_VERIFICATION_GRACE_MS) : undefined,
          payload: {
            packageName,
            purchaseTokenHash: stored?.purchaseTokenHash ?? null,
            productId: stored?.productId ?? null,
            productType: stored?.productType ?? null,
            notificationType: notification.notificationType,
            orderIdHash: notification.orderId ? this.hasher.hash(notification.orderId) : null,
            refundType: notification.refundType,
            eventTimeMillis: safeEventTime(notification.eventTimeMillis),
            publishTime: envelope.message?.publishTime ?? null
          }
        });
    await this.jobs.enqueue({
      jobType: 'google-play.rtdn.process',
      jobId: `google-play:rtdn:${messageId}`,
      payload: { providerEventRowId: eventRowId },
      // The foreground app normally submits a new purchase immediately. Give
      // that user-facing path a brief head start while retaining RTDN as the
      // durable recovery authority when the app is absent or interrupted.
      runAfter: prefersForegroundVerification(notification)
        ? new Date(Date.now() + DIRECT_VERIFICATION_GRACE_MS)
        : undefined,
      maxAttempts: 12
    });
    this.metrics.recordWebhookEvent({
      provider: 'google_play',
      eventType: notification.eventType,
      status: existing ? 'duplicate' : 'processed'
    });
    return { duplicate: Boolean(existing) };
  }

  private async storeToken(notification: ParsedNotification, packageName: string): Promise<{
    purchaseTokenHash: string;
    productId: string | null;
    productType: GooglePlayProductType | null;
  } | null> {
    if (!notification.purchaseToken) return null;
    const record = await this.tokens.storeToken({
      purchaseToken: notification.purchaseToken,
      packageName,
      productId: notification.productId,
      productType: notification.productType
    });
    return {
      purchaseTokenHash: record.purchaseTokenHash,
      productId: record.productId,
      productType: record.productType
    };
  }
}

function prefersForegroundVerification(notification: ParsedNotification): boolean {
  return notification.eventType === 'subscription_notification'
    || notification.eventType === 'one_time_product_notification';
}

interface ParsedNotification {
  packageName: string | null;
  eventTimeMillis: string | number | null;
  eventType: string;
  notificationType: string;
  productId: string | null;
  productType: GooglePlayProductType | null;
  purchaseToken: string | null;
  orderId: string | null;
  refundType: string | null;
}

function decodeNotification(encoded: string | undefined): ParsedNotification {
  if (!encoded) badRequest('Pub/Sub message data is required.');
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as Record<string, unknown>;
  } catch {
    badRequest('Pub/Sub message data is not valid base64 JSON.');
  }
  const subscription = object(body.subscriptionNotification);
  if (subscription.purchaseToken) {
    return parsed(body, subscription, 'subscription', null, 'subscription_notification');
  }
  const oneTime = object(body.oneTimeProductNotification);
  if (oneTime.purchaseToken) {
    return parsed(body, oneTime, 'one_time', string(oneTime.sku), 'one_time_product_notification');
  }
  const voided = object(body.voidedPurchaseNotification);
  if (voided.purchaseToken) {
    const productType = voidedProductType(voided.productType);
    return {
      ...parsed(body, voided, productType, null, 'voided_purchase_notification'),
      orderId: requiredText(string(voided.orderId), 'Voided Google Play notification orderId is required.'),
      refundType: String(voided.refundType ?? 'unknown')
    };
  }
  const test = object(body.testNotification);
  if (body.testNotification && Object.keys(test).length > 0) {
    return {
      packageName: string(body.packageName),
      eventTimeMillis: typeof body.eventTimeMillis === 'string' || typeof body.eventTimeMillis === 'number' ? body.eventTimeMillis : null,
      eventType: 'test_notification',
      notificationType: String(test.version ?? 'unknown'),
      productId: null,
      productType: null,
      purchaseToken: null,
      orderId: null,
      refundType: null
    };
  }
  badRequest('Google Play notification does not contain a supported purchase change.');
}

function parsed(
  body: Record<string, unknown>,
  detail: Record<string, unknown>,
  productType: GooglePlayProductType,
  productId: string | null,
  eventType: string
): ParsedNotification {
  return {
    packageName: string(body.packageName),
    eventTimeMillis: typeof body.eventTimeMillis === 'string' || typeof body.eventTimeMillis === 'number' ? body.eventTimeMillis : null,
    eventType,
    notificationType: String(detail.notificationType ?? 'unknown'),
    productId,
    productType,
    purchaseToken: requiredText(string(detail.purchaseToken), 'Google Play notification purchaseToken is required.'),
    orderId: null,
    refundType: null
  };
}

function voidedProductType(value: unknown): GooglePlayProductType {
  if (Number(value) === 1) return 'subscription';
  if (Number(value) === 2) return 'one_time';
  badRequest('Voided Google Play notification productType is invalid.');
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function string(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function requiredText(value: string | null | undefined, detail: string): string {
  if (!value) badRequest(detail);
  return value;
}

function safeEventTime(value: string | number | null): string | null {
  if (value === null) return null;
  const millis = Number(value);
  if (!Number.isFinite(millis)) return null;
  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
