import { ProviderEventProcessor } from '../../application/ProviderEventProcessor.js';
import Stripe from 'stripe';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { parseJson } from '../../../../db/knex.js';
import { badRequest, conflict } from '../../../../http/errors.js';
import type { MetricsService } from '../../../../metrics/MetricsService.js';
import type { CheckoutSessionRepository } from '../../../checkout/domain/CheckoutSessionRepository.js';
import type { EntitlementGrantRepository } from '../../../entitlement-grants/domain/EntitlementGrantRepository.js';
import { BillingApplicationService } from '../../../internal/application/BillingApplicationService.js';
import type { PlanRepository } from '../../../plans/domain/PlanRepository.js';
import type { BillingProviderRegistry } from '../../../providers/domain/BillingProviderRegistry.js';
import { stripeSubscriptionLifecycle } from '../../../providers/infrastructure/stripe/StripeSubscriptionLifecycle.js';
import { StripeEventPolicy } from '../../../providers/infrastructure/stripe/StripeEventPolicy.js';
import { PaymentAttemptService } from '../../../payment-attempts/application/PaymentAttemptService.js';
import { ProductEventService } from '../../../product-events/application/ProductEventService.js';
import type { PurchaseRepository } from '../../../purchases/domain/PurchaseRepository.js';
import { TimelineService } from '../../../timeline/application/TimelineService.js';
import type { ProviderEventRepository } from '../../domain/ProviderEventRepository.js';

@injectable()
export class StripeWebhookService {
  constructor(
    @inject(TYPES.BillingApplicationService) private readonly billing: BillingApplicationService,
    @inject(TYPES.ProviderEventRepository) private readonly events: ProviderEventRepository,
    @inject(TYPES.CheckoutSessionRepository) private readonly checkoutSessions: CheckoutSessionRepository,
    @inject(TYPES.PurchaseRepository) private readonly purchases: PurchaseRepository,
    @inject(TYPES.PlanRepository) private readonly plans: PlanRepository,
    @inject(TYPES.EntitlementGrantRepository) private readonly grants: EntitlementGrantRepository,
    @inject(TYPES.BillingProviderRegistry) private readonly providers: BillingProviderRegistry,
    @inject(TYPES.PaymentAttemptService) private readonly paymentAttempts: PaymentAttemptService,
    @inject(TYPES.ProductEventService) private readonly productEvents: ProductEventService,
    @inject(TYPES.TimelineService) private readonly timeline: TimelineService,
    @inject(TYPES.MetricsService) private readonly metrics: MetricsService,
    @inject(TYPES.ProviderEventProcessor) private readonly processor: ProviderEventProcessor
  ) {}

  async handle(payload: Buffer, signature: string | undefined): Promise<{ received: true; duplicate?: true }> {
    if (!signature) badRequest('Missing Stripe webhook signature.');
    const provider = this.providers.getProvider('stripe');
    const event = await provider.verifyWebhook(payload, signature);
    const existing = await this.events.find('stripe', event.providerEventId);
    if (existing) {
      if (String(existing.processing_status ?? existing.processingStatus) !== 'processed') {
        await this.processStoredEvent(Number(existing.id), 'webhook.retry', { throwOnFailure: true });
        return { received: true };
      }
      this.metrics.recordWebhookEvent({ provider: 'stripe', eventType: event.eventType, status: 'duplicate' });
      return { received: true, duplicate: true };
    }
    const eventRowId = await this.events.create({ provider: 'stripe', providerEventId: event.providerEventId, eventType: event.eventType, payload: event.payload });
    await this.processStoredEvent(eventRowId, 'webhook', { throwOnFailure: true });
    return { received: true };
  }

  async reprocess(providerEventRowId: number, triggeredBy = 'admin'): Promise<void> {
    await this.processStoredEvent(providerEventRowId, triggeredBy);
  }

  async reprocessFailed(): Promise<number> {
    const failed = await this.events.listFailed();
    let processed = 0;
    for (const row of failed) {
      if (row.provider !== 'stripe') continue;
      await this.processStoredEvent(Number(row.id), 'admin.bulk');
      processed += 1;
    }
    return processed;
  }

  private async processStoredEvent(id: number, triggeredBy: string, options: { throwOnFailure?: boolean } = {}): Promise<void> {
    await this.processor.process(id, 'stripe', triggeredBy, async row => {
      const event = parseJson<Stripe.Event>(row.payload_json, row.payload_json as Stripe.Event);
      await this.processStripeEvent(event);
      this.metrics.recordWebhookEvent({ provider: 'stripe', eventType: event.type, status: 'processed' });
    }, options.throwOnFailure ?? false);
  }

  private async processStripeEvent(event: Stripe.Event): Promise<void> {
    if (!StripeEventPolicy.handles(event.type)) {
      this.metrics.recordWebhookEvent({ provider: 'stripe', eventType: event.type, status: 'ignored' });
      return;
    }
    if (event.type === 'checkout.session.completed') {
      await this.processCheckoutSessionCompleted(event.data.object as Stripe.Checkout.Session);
      return;
    }
    if (event.type === 'checkout.session.expired') {
      await this.processCheckoutSessionExpired(event.data.object as Stripe.Checkout.Session);
      return;
    }
    if (event.type.startsWith('invoice.')) {
      await this.processInvoice(event, event.data.object as Stripe.Invoice);
      return;
    }
    if (event.type.startsWith('refund.')) {
      await this.processRefund(event, event.data.object as Stripe.Refund);
      return;
    }
    if (event.type === 'charge.refunded') {
      await this.processChargeRefunded(event, event.data.object as Stripe.Charge);
      return;
    }
    if (event.type.startsWith('charge.dispute.')) {
      await this.processDispute(event, event.data.object as Stripe.Dispute);
      return;
    }
    const subscription = event.data.object as Stripe.Subscription;
    const metadata = subscription.metadata ?? {};
    const billingAccountId = Number(metadata.billing_account_id);
    const productCode = metadata.product_code;
    const planCode = metadata.plan_code;
    if (!billingAccountId || !productCode || !planCode) {
      throw new Error('Stripe subscription event is missing billing metadata.');
    }
    const subscriptionLifecycle = stripeSubscriptionLifecycle(subscription);
    const lifecycle = await this.billing.upsertSubscriptionFromProvider({
      provider: 'stripe',
      providerEnvironment: 'default',
      providerSubscriptionId: subscription.id,
      billingAccountId,
      productCode,
      planCode,
      status: event.type === 'customer.subscription.deleted' ? 'canceled' : subscription.status,
      currentPeriodStart: subscriptionLifecycle.currentPeriodStart,
      currentPeriodEnd: subscriptionLifecycle.currentPeriodEnd,
      cancelAtPeriodEnd: subscriptionLifecycle.cancelAtPeriodEnd,
      rawProviderStatus: subscription.status,
      metadata,
      lifecycleSourceResourceId: event.id,
      lifecycleSourceResourceType: 'event'
    });
    if (lifecycle.stale) return;
    await this.timeline.append({
      productCode,
      billingAccountId,
      externalAccountId: metadata.account_id ?? null,
      category: 'subscription',
      eventType: event.type,
      provider: 'stripe',
      providerResourceId: subscription.id,
      summary: `Subscription ${subscription.status} for ${planCode}`,
      metadata
    });
    if (
      subscriptionLifecycle.cancelAtPeriodEnd &&
      subscriptionLifecycle.currentPeriodEnd &&
      event.type !== 'customer.subscription.deleted'
    ) {
      await this.productEvents.publish({
        productCode,
        billingAccountId,
        eventType: 'subscription.cancel_scheduled',
        idempotencyKey: `subscription.cancel_scheduled:stripe:${subscription.id}:${subscriptionLifecycle.currentPeriodEnd.toISOString()}`,
        source: {
          provider: 'stripe',
          resourceType: 'subscription',
          resourceId: subscription.id
        },
        payload: {
          planCode,
          subscriptionId: subscription.id,
          currentPeriodEnd: subscriptionLifecycle.currentPeriodEnd.toISOString()
        }
      });
    }
  }

  private async processCheckoutSessionCompleted(session: Stripe.Checkout.Session): Promise<void> {
    const metadata = session.metadata ?? {};
    const billingAccountId = Number(metadata.billing_account_id);
    const productCode = metadata.product_code;
    const planCode = metadata.plan_code;
    if (!billingAccountId || !productCode || !planCode) {
      throw new Error('Stripe Checkout session is missing billing metadata.');
    }
    await this.billing.finalizeCheckoutSession(productCode, {
      provider: 'stripe',
      providerSessionId: session.id
    });
  }

  private async processCheckoutSessionExpired(session: Stripe.Checkout.Session): Promise<void> {
    const metadata = session.metadata ?? {};
    const checkoutSession = await this.checkoutSessions.findByProviderSession('stripe', session.id);
    if (checkoutSession && ['pending', 'created'].includes(String(checkoutSession.status))) {
      await this.checkoutSessions.markExpired(Number(checkoutSession.id));
    }
    await this.timeline.append({
      productCode: metadata.product_code ?? 'unknown',
      billingAccountId: metadata.billing_account_id ? Number(metadata.billing_account_id) : null,
      externalAccountId: metadata.account_id ?? null,
      category: 'checkout',
      eventType: 'checkout.session.expired',
      provider: 'stripe',
      providerResourceId: session.id,
      severity: 'warning',
      summary: `Checkout expired for ${metadata.plan_code ?? 'unknown plan'}`,
      metadata
    });
  }

  private async processInvoice(event: Stripe.Event, invoice: Stripe.Invoice): Promise<void> {
    const invoiceAny = invoice as unknown as {
      subscription?: string | { id?: string; metadata?: Record<string, string> } | null;
      subscription_details?: { metadata?: Record<string, string> | null } | null;
      payment_intent?: string | { id?: string } | null;
      last_finalization_error?: { message?: string } | null;
    };
    const metadata = invoice.metadata && Object.keys(invoice.metadata).length
      ? invoice.metadata
      : invoiceAny.subscription_details?.metadata ?? {};
    const subscriptionId = typeof invoiceAny.subscription === 'string'
      ? invoiceAny.subscription
      : invoiceAny.subscription?.id ?? null;
    const paymentIntentId = typeof invoiceAny.payment_intent === 'string'
      ? invoiceAny.payment_intent
      : invoiceAny.payment_intent?.id ?? null;
    const billingAccountId = metadata.billing_account_id ? Number(metadata.billing_account_id) : null;
    const status = event.type === 'invoice.payment_failed'
      ? 'failed'
      : event.type === 'invoice.finalization_failed'
        ? 'finalization_failed'
        : 'succeeded';
    const failureReason = invoiceAny.last_finalization_error?.message ?? (event.type === 'invoice.payment_failed' ? 'Provider reported payment failure.' : null);
    await this.paymentAttempts.upsert({
      billingAccountId,
      productCode: metadata.product_code ?? null,
      planCode: metadata.plan_code ?? null,
      provider: 'stripe',
      providerInvoiceId: invoice.id ?? event.id,
      providerPaymentIntentId: paymentIntentId,
      providerSubscriptionId: subscriptionId,
      status,
      amountDue: invoice.amount_due,
      amountPaid: invoice.amount_paid,
      currency: invoice.currency ?? 'usd',
      failureReason,
      attemptedAt: invoice.status_transitions?.paid_at ? new Date(invoice.status_transitions.paid_at * 1000) : new Date(event.created * 1000),
      metadata: invoice as unknown as Record<string, unknown>
    });
    await this.timeline.append({
      productCode: metadata.product_code ?? 'unknown',
      billingAccountId,
      externalAccountId: metadata.account_id ?? null,
      category: 'payment',
      eventType: event.type,
      provider: 'stripe',
      providerResourceId: invoice.id ?? event.id,
      severity: status === 'failed' || status === 'finalization_failed' ? 'warning' : 'info',
      summary: `Invoice payment ${status} for ${metadata.plan_code ?? subscriptionId ?? 'subscription'}`,
      metadata: { providerInvoiceId: invoice.id, providerSubscriptionId: subscriptionId, failureReason }
    });
  }

  private async processRefund(event: Stripe.Event, refund: Stripe.Refund): Promise<void> {
    const purchase = await this.purchases.applyLifecycleEvent({
      provider: 'stripe',
      providerEventId: event.id,
      providerObjectId: refund.id,
      providerPaymentIntentId: typeof refund.payment_intent === 'string' ? refund.payment_intent : refund.payment_intent?.id,
      providerChargeId: typeof refund.charge === 'string' ? refund.charge : refund.charge?.id,
      lifecycleType: 'refund',
      eventType: event.type,
      status: refund.status ?? 'unknown',
      amount: refund.amount,
      currency: refund.currency ?? 'usd',
      metadata: refund as unknown as Record<string, unknown>
    });
    if (!purchase) conflict('Refund arrived before its purchase was mirrored; retry after checkout fulfillment.');
    await this.applyRefundPolicy(purchase);
  }

  private async processChargeRefunded(event: Stripe.Event, charge: Stripe.Charge): Promise<void> {
    const purchase = await this.purchases.findByProviderPayment('stripe', {
      providerPaymentIntentId: typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id ?? null,
      providerChargeId: charge.id
    });
    if (!purchase) return;
    await this.timeline.append({
      productCode: purchase.productCode,
      billingAccountId: purchase.billingAccountId,
      externalAccountId: purchase.externalAccountId,
      category: 'refund',
      eventType: event.type,
      provider: 'stripe',
      providerResourceId: charge.id,
      severity: 'info',
      summary: `Charge refund signal for ${purchase.planCode}`,
      metadata: charge as unknown as Record<string, unknown>
    });
  }

  private async processDispute(event: Stripe.Event, dispute: Stripe.Dispute): Promise<void> {
    const chargeId = typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id;
    const provider = this.providers.getProvider('stripe');
    const providerPaymentIntentId = chargeId && provider.findPaymentIntentIdForCharge
      ? await provider.findPaymentIntentIdForCharge(chargeId)
      : null;
    const purchase = await this.purchases.applyLifecycleEvent({
      provider: 'stripe',
      providerEventId: event.id,
      providerObjectId: dispute.id,
      providerPaymentIntentId,
      providerChargeId: chargeId,
      lifecycleType: 'dispute',
      eventType: event.type,
      status: dispute.status,
      amount: dispute.amount,
      currency: dispute.currency ?? 'usd',
      metadata: dispute as unknown as Record<string, unknown>
    });
    if (purchase) {
      await this.timeline.append({
        productCode: purchase.productCode,
        billingAccountId: purchase.billingAccountId,
        externalAccountId: purchase.externalAccountId,
        category: 'dispute',
        eventType: event.type,
        provider: 'stripe',
        providerResourceId: dispute.id,
        severity: 'warning',
        summary: `Dispute ${dispute.status} for ${purchase.planCode}`,
        metadata: dispute
      });
    }
  }

  private async applyRefundPolicy(purchase: Awaited<ReturnType<PurchaseRepository['applyLifecycleEvent']>>): Promise<void> {
    if (!purchase) return;
    const plan = await this.plans.find(purchase.productCode, purchase.planCode);
    const policy = plan?.purchaseEntitlementPolicy ?? 'manual_review';
    const isFullRefund = purchase.amount !== null && purchase.amount > 0 && purchase.refundedAmount >= purchase.amount;
    // PurchaseRepository applies the plan policy inside the purchase transaction.
    await this.timeline.append({
      productCode: purchase.productCode,
      billingAccountId: purchase.billingAccountId,
      externalAccountId: purchase.externalAccountId,
      category: 'refund',
      eventType: 'refund.updated',
      provider: purchase.provider,
      providerResourceId: purchase.providerPaymentIntentId ?? purchase.providerChargeId,
      severity: isFullRefund && policy === 'manual_review' ? 'warning' : 'info',
      summary: `Refund state ${purchase.refundStatus ?? purchase.status} for ${purchase.planCode}`,
      metadata: { policy, refundedAmount: purchase.refundedAmount, amount: purchase.amount }
    });
  }
}
