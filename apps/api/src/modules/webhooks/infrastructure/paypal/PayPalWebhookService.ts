import { ProviderEventProcessor } from '../../application/ProviderEventProcessor.js';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { parseJson } from '../../../../db/knex.js';
import { badRequest } from '../../../../http/errors.js';
import type { MetricsService } from '../../../../metrics/MetricsService.js';
import type { CheckoutSessionRepository } from '../../../checkout/domain/CheckoutSessionRepository.js';
import { BillingApplicationService } from '../../../internal/application/BillingApplicationService.js';
import type { BillingProviderRegistry } from '../../../providers/domain/BillingProviderRegistry.js';
import type { PurchaseRepository } from '../../../purchases/domain/PurchaseRepository.js';
import { TimelineService } from '../../../timeline/application/TimelineService.js';
import type { ProviderEventRepository } from '../../domain/ProviderEventRepository.js';

type PayPalEvent = {
  id?: string;
  event_type?: string;
  resource?: Record<string, unknown>;
};

type PayPalCapture = {
  id?: string;
  status?: string;
  amount?: { currency_code?: string; value?: string };
  supplementary_data?: { related_ids?: { order_id?: string } };
};

@injectable()
export class PayPalWebhookService {
  constructor(
    @inject(TYPES.BillingApplicationService) private readonly billing: BillingApplicationService,
    @inject(TYPES.ProviderEventRepository) private readonly events: ProviderEventRepository,
    @inject(TYPES.CheckoutSessionRepository) private readonly checkoutSessions: CheckoutSessionRepository,
    @inject(TYPES.PurchaseRepository) private readonly purchases: PurchaseRepository,
    @inject(TYPES.BillingProviderRegistry) private readonly providers: BillingProviderRegistry,
    @inject(TYPES.TimelineService) private readonly timeline: TimelineService,
    @inject(TYPES.MetricsService) private readonly metrics: MetricsService,
    @inject(TYPES.ProviderEventProcessor) private readonly processor: ProviderEventProcessor
  ) {}

  async handle(payload: Buffer, headers: Record<string, string | string[] | undefined>): Promise<{ received: true; duplicate?: true }> {
    ensurePayPalVerificationHeaders(headers);
    const provider = this.providers.getProvider('paypal');
    const event = await provider.verifyWebhook(payload, 'paypal', headers);
    const existing = await this.events.find('paypal', event.providerEventId);
    if (existing) {
      if (String(existing.processing_status ?? existing.processingStatus) !== 'processed') {
        await this.processStoredEvent(Number(existing.id), 'webhook.retry');
        return { received: true };
      }
      this.metrics.recordWebhookEvent({ provider: 'paypal', eventType: event.eventType, status: 'duplicate' });
      return { received: true, duplicate: true };
    }
    const eventRowId = await this.events.create({ provider: 'paypal', providerEventId: event.providerEventId, eventType: event.eventType, payload: event.payload });
    await this.processStoredEvent(eventRowId, 'webhook');
    return { received: true };
  }

  async reprocess(providerEventRowId: number, triggeredBy = 'admin'): Promise<void> {
    await this.processStoredEvent(providerEventRowId, triggeredBy);
  }

  async reprocessFailed(): Promise<number> {
    const failed = await this.events.listFailed();
    let processed = 0;
    for (const row of failed) {
      if (row.provider !== 'paypal') continue;
      await this.processStoredEvent(Number(row.id), 'admin.bulk');
      processed += 1;
    }
    return processed;
  }

  private async processStoredEvent(id: number, triggeredBy: string): Promise<void> {
    await this.processor.process(id, 'paypal', triggeredBy, async row => {
      const event = parseJson<PayPalEvent>(row.payload_json, row.payload_json as PayPalEvent);
      await this.processPayPalEvent(event);
      this.metrics.recordWebhookEvent({ provider: 'paypal', eventType: event.event_type ?? 'unknown', status: 'processed' });
    });
  }

  private async processPayPalEvent(event: PayPalEvent): Promise<void> {
    const eventType = event.event_type ?? 'unknown';
    const resource = event.resource ?? {};

    if (eventType === 'CHECKOUT.ORDER.APPROVED') {
      const orderId = stringValue(resource.id);
      if (!orderId) throw new Error('PayPal approved order is missing id.');
      const provider = this.providers.getProvider('paypal');
      const captureResult = provider.captureCheckoutSession ? await provider.captureCheckoutSession(orderId) : null;
      await this.processCapturedOrder(orderId, captureResult);
      return;
    }

    if (eventType === 'CHECKOUT.ORDER.COMPLETED') {
      const orderId = stringValue(resource.id);
      if (!orderId) throw new Error('PayPal completed order is missing id.');
      await this.processCapturedOrder(orderId, resource);
      return;
    }

    if (eventType === 'PAYMENT.CAPTURE.COMPLETED' || eventType === 'PAYMENT.CAPTURE.PENDING' || eventType === 'PAYMENT.CAPTURE.DENIED') {
      await this.processCapture(resource as PayPalCapture);
      return;
    }

    if (eventType.startsWith('BILLING.SUBSCRIPTION.')) {
      await this.processSubscription(eventType, event.id ?? null, resource);
      return;
    }

    if (eventType === 'PAYMENT.CAPTURE.REFUNDED' || eventType === 'PAYMENT.CAPTURE.REVERSED') {
      await this.processRefund(eventType, event.id ?? null, resource);
      return;
    }

    if (eventType.startsWith('CUSTOMER.DISPUTE.')) {
      await this.processDispute(eventType, event.id ?? null, resource);
      return;
    }

    this.metrics.recordWebhookEvent({ provider: 'paypal', eventType, status: 'ignored' });
  }

  private async processCapturedOrder(orderId: string, resource: unknown): Promise<void> {
    const captures = extractCaptures(resource);
    if (captures.length === 0) {
      const checkout = await this.checkoutSessions.findByProviderSession('paypal', orderId);
      if (checkout) {
        await this.timeline.append({
          productCode: String(checkout.product_code),
          billingAccountId: Number(checkout.billing_account_id),
          category: 'purchase',
          eventType: 'paypal.order.completed',
          provider: 'paypal',
          providerResourceId: orderId,
          summary: `PayPal order completed for ${String(checkout.plan_code)}`,
          metadata: resource as Record<string, unknown>
        });
      }
      return;
    }
    for (const capture of captures) {
      await this.processCapture({ ...capture, supplementary_data: { related_ids: { order_id: orderId } } });
    }
  }

  private async processCapture(capture: PayPalCapture): Promise<void> {
    const orderId = capture.supplementary_data?.related_ids?.order_id;
    const checkout = orderId ? await this.checkoutSessions.findByProviderSession('paypal', orderId) : null;
    if (!checkout) return;

    // Use the same provider snapshot and transactional lifecycle as browser finalization.
    await this.billing.finalizeCheckoutSession(String(checkout.product_code), {
      provider: 'paypal',
      providerSessionId: String(checkout.provider_session_id)
    });
  }

  private async processSubscription(eventType: string, providerEventId: string | null, resource: Record<string, unknown>): Promise<void> {
    const subscriptionId = stringValue(resource.id);
    if (!subscriptionId) throw new Error('PayPal subscription event is missing id.');
    const checkout = await this.checkoutSessions.findByProviderSession('paypal', subscriptionId);
    if (!checkout) return;
    const status = mapPayPalSubscriptionStatus(eventType, stringValue(resource.status));
    const period = paypalSubscriptionPeriod(eventType, providerEventId, resource);
    await this.billing.upsertSubscriptionFromProvider({
      provider: 'paypal',
      providerEnvironment: 'default',
      providerSubscriptionId: subscriptionId,
      billingAccountId: Number(checkout.billing_account_id),
      productCode: String(checkout.product_code),
      planCode: String(checkout.plan_code),
      status,
      currentPeriodStart: period.periodStart,
      currentPeriodEnd: period.periodEnd,
      currentPeriodKey: period.periodKey,
      cancelAtPeriodEnd: false,
      rawProviderStatus: stringValue(resource.status) ?? eventType,
      metadata: resource,
      lifecycleSourceResourceId: providerEventId ?? `${subscriptionId}:${period.periodKey ?? status}`,
      lifecycleSourceResourceType: 'event'
    });
    if (status === 'active') {
      await this.checkoutSessions.markCompleted(Number(checkout.id));
    }
    if (!(eventType === 'BILLING.SUBSCRIPTION.ACTIVATED' && String(checkout.status) === 'completed')) {
      await this.timeline.append({
        productCode: String(checkout.product_code),
        billingAccountId: Number(checkout.billing_account_id),
        category: 'subscription',
        eventType,
        provider: 'paypal',
        providerResourceId: subscriptionId,
        summary: `PayPal subscription ${status} for ${String(checkout.plan_code)}`,
        metadata: resource
      });
    }
  }

  private async processRefund(eventType: string, providerEventId: string | null, resource: Record<string, unknown>): Promise<void> {
    const captureId = captureIdFromRefund(resource);
    const purchase = await this.purchases.applyLifecycleEvent({
      provider: 'paypal',
      providerEventId,
      providerObjectId: stringValue(resource.id) ?? `${eventType}:${Date.now()}`,
      providerChargeId: captureId,
      lifecycleType: 'refund',
      eventType,
      status: stringValue(resource.status) ?? 'unknown',
      amount: parsePayPalAmount((resource.amount as { value?: string } | undefined)?.value),
      currency: (resource.amount as { currency_code?: string } | undefined)?.currency_code?.toLowerCase() ?? null,
      metadata: resource
    });
    if (purchase) {
      await this.timeline.append({
        productCode: purchase.productCode,
        billingAccountId: purchase.billingAccountId,
        externalAccountId: purchase.externalAccountId,
        category: 'refund',
        eventType,
        provider: 'paypal',
        providerResourceId: stringValue(resource.id) ?? captureId,
        severity: 'warning',
        summary: `PayPal refund ${resource.status ?? 'updated'} for ${purchase.planCode}`,
        metadata: resource
      });
    }
  }

  private async processDispute(eventType: string, providerEventId: string | null, resource: Record<string, unknown>): Promise<void> {
    const transaction = ((resource.disputed_transactions as Array<Record<string, unknown>> | undefined) ?? [])[0];
    const captureId = stringValue(transaction?.seller_transaction_id);
    const purchase = await this.purchases.applyLifecycleEvent({
      provider: 'paypal',
      providerEventId,
      providerObjectId: stringValue(resource.dispute_id) ?? stringValue(resource.id) ?? `${eventType}:${Date.now()}`,
      providerChargeId: captureId,
      lifecycleType: 'dispute',
      eventType,
      status: stringValue(resource.status) ?? 'unknown',
      amount: parsePayPalAmount((resource.dispute_amount as { value?: string } | undefined)?.value),
      currency: (resource.dispute_amount as { currency_code?: string } | undefined)?.currency_code?.toLowerCase() ?? null,
      metadata: resource
    });
    if (purchase) {
      await this.timeline.append({
        productCode: purchase.productCode,
        billingAccountId: purchase.billingAccountId,
        externalAccountId: purchase.externalAccountId,
        category: 'dispute',
        eventType,
        provider: 'paypal',
        providerResourceId: stringValue(resource.dispute_id) ?? stringValue(resource.id),
        severity: 'warning',
        summary: `PayPal dispute ${resource.status ?? 'updated'} for ${purchase.planCode}`,
        metadata: resource
      });
    }
  }
}

function extractCaptures(resource: unknown): PayPalCapture[] {
  const units = (resource as { purchase_units?: Array<{ payments?: { captures?: PayPalCapture[] } }> } | null)?.purchase_units ?? [];
  return units.flatMap((unit) => unit.payments?.captures ?? []);
}

function parsePayPalAmount(value: string | undefined): number | null {
  if (!value) return null;
  return Math.round(Number(value) * 100);
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function ensurePayPalVerificationHeaders(headers: Record<string, string | string[] | undefined>): void {
  const requiredHeaders = [
    'paypal-transmission-id',
    'paypal-transmission-time',
    'paypal-cert-url',
    'paypal-auth-algo',
    'paypal-transmission-sig'
  ];
  if (requiredHeaders.some((key) => !header(headers, key))) {
    badRequest('Missing PayPal webhook verification headers.');
  }
}

function header(headers: Record<string, string | string[] | undefined>, key: string): string {
  const lowerKey = key.toLowerCase();
  const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === lowerKey);
  const value = entry?.[1];
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function dateValue(value: unknown): Date | null {
  const text = stringValue(value);
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

function paypalSubscriptionPeriod(eventType: string, providerEventId: string | null, resource: Record<string, unknown>): { periodStart: Date | null; periodEnd: Date | null; periodKey: string | null } {
  const billingInfo = objectValue(resource.billing_info);
  const lastPayment = objectValue(billingInfo?.last_payment);
  const periodStart =
    dateValue(lastPayment?.time) ??
    dateValue(resource.start_time) ??
    dateValue(resource.create_time) ??
    dateValue(resource.status_update_time) ??
    dateValue(resource.update_time);
  const periodEnd = dateValue(billingInfo?.next_billing_time);
  const periodKey = periodStart
    ? null
    : isPayPalSubscriptionCreditEvent(eventType) && providerEventId
    ? `event:${providerEventId}`
    : null;

  return { periodStart, periodEnd, periodKey };
}

function isPayPalSubscriptionCreditEvent(eventType: string): boolean {
  return eventType === 'BILLING.SUBSCRIPTION.ACTIVATED' ||
    eventType === 'BILLING.SUBSCRIPTION.RE-ACTIVATED' ||
    eventType === 'BILLING.SUBSCRIPTION.RENEWED';
}

function mapPayPalSubscriptionStatus(eventType: string, status: string | null): string {
  if (eventType.endsWith('.CANCELLED') || eventType.endsWith('.EXPIRED')) return 'canceled';
  if (eventType.endsWith('.SUSPENDED')) return 'paused';
  if (eventType.endsWith('.PAYMENT.FAILED')) return 'past_due';
  if (status === 'ACTIVE') return 'active';
  if (status === 'SUSPENDED') return 'paused';
  if (status === 'CANCELLED' || status === 'EXPIRED') return 'canceled';
  return 'incomplete';
}

function captureIdFromRefund(resource: Record<string, unknown>): string | null {
  const up = ((resource.links as Array<{ href?: string; rel?: string }> | undefined) ?? []).find((link) => link.rel === 'up')?.href;
  return up?.match(/captures\/([^/?]+)/)?.[1] ?? null;
}
