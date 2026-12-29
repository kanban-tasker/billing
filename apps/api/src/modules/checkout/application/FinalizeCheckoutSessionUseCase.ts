import type {
  CheckoutCreditGrantSummary,
  FinalizeCheckoutSessionRequest,
  FinalizeCheckoutSessionResponse,
  SubscriptionStatus,
  UsageCreditGrantDto
} from '@billing/types';
import type { ProviderCheckoutFinalizationResult } from '@billing/core';
import { inject, injectable, optional } from 'inversify';
import type { CheckoutFinalizationCheckpoint } from '../domain/CheckoutFinalizationCheckpoint.js';
import { badRequest, notFound } from '../../../http/errors.js';
import { TYPES } from '../../../di/types.js';
import type { CheckoutSessionRepository } from '../domain/CheckoutSessionRepository.js';
import type { BillingAccountRepository } from '../../accounts/domain/BillingAccountRepository.js';
import type { BillingProviderRegistry } from '../../providers/domain/BillingProviderRegistry.js';
import type { PurchaseRepository } from '../../purchases/domain/PurchaseRepository.js';
import type { EntitlementRepository } from '../../entitlements/domain/EntitlementRepository.js';
import type { EntitlementGrantRepository } from '../../entitlement-grants/domain/EntitlementGrantRepository.js';
import type { SubscriptionRepository } from '../../subscriptions/domain/SubscriptionRepository.js';
import { TimelineService } from '../../timeline/application/TimelineService.js';
import { UsageService } from '../../usage/application/UsageService.js';
import { ProductEventService } from '../../product-events/application/ProductEventService.js';

@injectable()
export class FinalizeCheckoutSessionUseCase {
  constructor(
    @inject(TYPES.CheckoutSessionRepository) private readonly checkoutSessions: CheckoutSessionRepository,
    @inject(TYPES.AccountRepository) private readonly accounts: BillingAccountRepository,
    @inject(TYPES.BillingProviderRegistry) private readonly providers: BillingProviderRegistry,
    @inject(TYPES.PurchaseRepository) private readonly purchases: PurchaseRepository,
    @inject(TYPES.EntitlementRepository) private readonly entitlements: EntitlementRepository,
    @inject(TYPES.EntitlementGrantRepository) private readonly grants: EntitlementGrantRepository,
    @inject(TYPES.SubscriptionRepository) private readonly subscriptions: SubscriptionRepository,
    @inject(TYPES.TimelineService) private readonly timeline: TimelineService,
    @inject(TYPES.UsageService) private readonly usage: UsageService,
    @inject(TYPES.ProductEventService) private readonly productEvents: ProductEventService,
    @inject(TYPES.CheckoutFinalizationCheckpoint) @optional() private readonly checkpoint?: CheckoutFinalizationCheckpoint
  ) {}

  async execute(productCode: string, input: FinalizeCheckoutSessionRequest): Promise<FinalizeCheckoutSessionResponse> {
    const checkout = await this.checkoutSessions.findByProviderSession(input.provider, input.providerSessionId);
    if (!checkout || checkout.status === 'account_deleted' || String(checkout.product_code) !== productCode) {
      notFound('Checkout session was not found for this product.');
    }
    await this.validateAccountOwnership(productCode, input, checkout);
    // Provider webhook finalization has no client account assertion and must not consume client faults.
    if (input.accountId) {
      await this.checkpoint?.beforeFinalize({ productCode, accountId: Number(checkout.billing_account_id),
        checkoutId: Number(checkout.id), provider: input.provider, providerSessionId: input.providerSessionId });
    }

    const checkoutMode = String(checkout.checkout_mode) === 'payment' ? 'payment' : 'subscription';
    const provider = this.providers.getProvider(input.provider);
    if (!provider.finalizeCheckoutSession) {
      return {
        provider: input.provider,
        providerSessionId: input.providerSessionId,
        status: 'ignored',
        checkoutMode,
        fulfilled: false,
        message: 'This provider uses webhook-driven checkout fulfillment.'
      };
    }

    const result = await provider.finalizeCheckoutSession({
      providerSessionId: input.providerSessionId,
      mode: checkoutMode
    });

    if (checkoutMode === 'payment') {
      return this.finalizePayment(checkout, input, result);
    }

    return this.finalizeSubscription(checkout, input, result);
  }

  private async finalizePayment(
    checkout: Record<string, unknown>,
    input: FinalizeCheckoutSessionRequest,
    result: ProviderCheckoutFinalizationResult
  ): Promise<FinalizeCheckoutSessionResponse> {
    const capture = result.capture;
    if (!capture || capture.status !== 'COMPLETED') {
      await this.timeline.append({
        productCode: String(checkout.product_code),
        billingAccountId: Number(checkout.billing_account_id),
        category: 'checkout',
        eventType: `${input.provider}.checkout.finalize.pending`,
        provider: input.provider,
        providerResourceId: input.providerSessionId,
        summary: `Checkout is not ready to fulfill for ${String(checkout.plan_code)}.`,
        metadata: result.raw as Record<string, unknown>
      });
      return {
        provider: input.provider,
        providerSessionId: input.providerSessionId,
        status: result.status,
        checkoutMode: 'payment',
        fulfilled: false,
        message: 'Provider checkout is not completed yet.'
      };
    }

    const productCode = String(checkout.product_code);
    const planCode = String(checkout.plan_code);
    const billingAccountId = Number(checkout.billing_account_id);
    const lifecycle = await this.purchases.fulfillCheckout({
      checkoutId: Number(checkout.id),
      purchase: {
        billingAccountId, productCode, planCode, provider: input.provider,
        providerEnvironment: 'default', providerCheckoutSessionId: input.providerSessionId,
        providerPaymentIntentId: capture.providerPaymentIntentId ?? input.providerSessionId,
        providerChargeId: capture.providerChargeId ?? null, status: 'completed',
        priceVariantCode: String(checkout.price_variant_code ?? 'default'),
        amount: capture.amount ?? null, currency: capture.currency ?? String(checkout.currency ?? 'usd'),
        metadata: capture.raw as Record<string, unknown>
      },
      payment: capture,
      entitlements: await this.entitlements.list(productCode, planCode),
      credit: await this.usage.preparePurchaseCredits({
        productCode, planCode, billingAccountId, provider: input.provider,
        providerObjectId: capture.providerChargeId ?? input.providerSessionId
      })
    });
    if (lifecycle.eventId) await this.productEvents.wakeDelivery(lifecycle.eventId);
    return {
      provider: input.provider, providerSessionId: input.providerSessionId,
      status: lifecycle.purchase.status, checkoutMode: 'payment',
      fulfilled: lifecycle.fulfilled, purchaseId: lifecycle.purchase.id,
      ...(lifecycle.creditGrant ? { creditGrant: toCheckoutCreditGrantSummary(lifecycle.creditGrant, planCode) } : {})
    };
  }

  private async finalizeSubscription(
    checkout: Record<string, unknown>,
    input: FinalizeCheckoutSessionRequest,
    result: ProviderCheckoutFinalizationResult
  ): Promise<FinalizeCheckoutSessionResponse> {
    if (!result.subscription || result.subscription.status === 'incomplete') {
      await this.timeline.append({
        productCode: String(checkout.product_code),
        billingAccountId: Number(checkout.billing_account_id),
        category: 'checkout',
        eventType: `${input.provider}.subscription.finalize.pending`,
        provider: input.provider,
        providerResourceId: input.providerSessionId,
        summary: `Subscription approval is not complete for ${String(checkout.plan_code)}.`,
        metadata: result.raw as Record<string, unknown>
      });
      return {
        provider: input.provider,
        providerSessionId: input.providerSessionId,
        status: result.status,
        checkoutMode: 'subscription',
        fulfilled: false,
        message: 'Provider subscription is not active yet.'
      };
    }

    const status = toSubscriptionStatus(result.subscription.status);
    const lifecycle = await this.subscriptions.applyLifecycleTransition({
      subscription: {
        provider: input.provider,
        providerEnvironment: 'default',
        providerSubscriptionId: result.subscription.providerSubscriptionId,
        billingAccountId: Number(checkout.billing_account_id),
        productCode: String(checkout.product_code),
        planCode: String(checkout.plan_code),
        status,
        currentPeriodStart: result.subscription.currentPeriodStart ?? null,
        currentPeriodEnd: result.subscription.currentPeriodEnd ?? null,
        cancelAtPeriodEnd: result.subscription.cancelAtPeriodEnd ?? false,
        rawProviderStatus: result.subscription.rawStatus ?? result.subscription.status,
        metadata: result.subscription.metadata as Record<string, unknown>
      },
      sourceTransactionId: input.providerSessionId,
      activationEvent: {
        productCode: String(checkout.product_code),
        billingAccountId: Number(checkout.billing_account_id),
        eventType: 'subscription.activated',
        idempotencyKey: `subscription.activated:${input.provider}:${input.providerSessionId}`,
        source: {
          provider: input.provider,
          resourceType: 'checkout_session',
          resourceId: input.providerSessionId
        },
        payload: {
          planCode: String(checkout.plan_code),
          subscriptionId: result.subscription.providerSubscriptionId,
          status,
          currentPeriodStart: result.subscription.currentPeriodStart?.toISOString() ?? null,
          currentPeriodEnd: result.subscription.currentPeriodEnd?.toISOString() ?? null,
          cancelAtPeriodEnd: result.subscription.cancelAtPeriodEnd ?? false
        }
      }
    });
    if (lifecycle.activationEventId) {
      await this.productEvents.wakeDelivery(lifecycle.activationEventId);
    }
    if (lifecycle.subscriptionEntitled && !lifecycle.stale) {
      await this.usage.grantSubscriptionCredits({
        productCode: String(checkout.product_code),
        planCode: String(checkout.plan_code),
        billingAccountId: Number(checkout.billing_account_id),
        provider: input.provider,
        providerEnvironment: 'default',
        providerSubscriptionId: result.subscription.providerSubscriptionId,
        periodStart: result.subscription.currentPeriodStart ?? null,
        periodEnd: result.subscription.currentPeriodEnd ?? null
      });
    }
    await this.checkoutSessions.markCompleted(Number(checkout.id));
    if (!lifecycle.stale && String(checkout.status) !== 'completed') {
      await this.timeline.append({
        productCode: String(checkout.product_code),
        billingAccountId: Number(checkout.billing_account_id),
        category: 'subscription',
        eventType: `${input.provider}.subscription.finalized`,
        provider: input.provider,
        providerResourceId: result.subscription.providerSubscriptionId,
        summary: `${input.provider} subscription mirrored as ${status} for ${String(checkout.plan_code)}.`,
        metadata: result.subscription.metadata as Record<string, unknown>
      });
    }

    const fulfilled = lifecycle.subscriptionEntitled;
    if (!lifecycle.stale && fulfilled && result.subscription.cancelAtPeriodEnd && result.subscription.currentPeriodEnd) {
      await this.productEvents.publish({
        productCode: String(checkout.product_code),
        billingAccountId: Number(checkout.billing_account_id),
        eventType: 'subscription.cancel_scheduled',
        idempotencyKey: `subscription.cancel_scheduled:${input.provider}:${result.subscription.providerSubscriptionId}:${result.subscription.currentPeriodEnd.toISOString()}`,
        source: {
          provider: input.provider,
          resourceType: 'subscription',
          resourceId: result.subscription.providerSubscriptionId
        },
        payload: {
          planCode: String(checkout.plan_code),
          subscriptionId: result.subscription.providerSubscriptionId,
          currentPeriodEnd: result.subscription.currentPeriodEnd.toISOString()
        }
      });
    }
    return {
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      status: lifecycle.status,
      checkoutMode: 'subscription',
      fulfilled,
      subscriptionId: result.subscription.providerSubscriptionId
    };
  }

  private async validateAccountOwnership(
    productCode: string,
    input: FinalizeCheckoutSessionRequest,
    checkout: Record<string, unknown>
  ): Promise<void> {
    if (!input.accountId) return;
    const account = await this.accounts.findRow(productCode, input.accountId);
    if (!account) {
      notFound('Billing account was not found for checkout finalization.');
    }
    if (input.accountType && String(account.external_account_type) !== input.accountType) {
      badRequest('Checkout session does not belong to this billing account.');
    }
    if (Number(account.id) !== Number(checkout.billing_account_id)) {
      badRequest('Checkout session does not belong to this billing account.');
    }
  }
}

function toCheckoutCreditGrantSummary(grant: UsageCreditGrantDto, planCode: string): CheckoutCreditGrantSummary {
  return {
    id: grant.id,
    productCode: grant.productCode,
    planCode,
    meterCode: grant.meterCode,
    grantType: grant.grantType,
    creditsGranted: grant.originalAmount,
    creditsRemaining: grant.remainingAmount,
    sourceProvider: grant.sourceProvider,
    sourceType: grant.sourceType,
    sourceId: grant.sourceId,
    createdAt: grant.createdAt
  };
}

function toSubscriptionStatus(status: string): SubscriptionStatus {
  if (status === 'active' || status === 'trialing' || status === 'past_due' || status === 'canceled' || status === 'unpaid' || status === 'paused') {
    return status;
  }
  return 'incomplete';
}
