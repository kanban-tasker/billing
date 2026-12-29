import { CheckoutCreationService } from './CheckoutCreationService.js';
import { CheckoutStatementLabel } from '../domain/CheckoutStatementLabel.js';
import type { ProviderOperationEnvironments } from '../../providers/domain/ProviderOperationRepository.js';
import { isApprovedReturnDestination, type ReturnDestinations } from '../../checkout/domain/ReturnDestinationPolicy.js';
import type { BillingProvider, CheckoutSessionRequest } from '@billing/types';
import { createHash } from 'node:crypto';
import { inject, injectable } from 'inversify';
import { v7 as uuidv7 } from 'uuid';
import { TYPES } from '../../../di/types.js';
import { badRequest, conflict, notFound, serviceUnavailable } from '../../../http/errors.js';
import type { MetricsService } from '../../../metrics/MetricsService.js';
import { toIso } from '../../shared/mappers.js';
import type { BillingAccountRepository } from '../../accounts/domain/BillingAccountRepository.js';
import type { CheckoutSessionRepository } from '../domain/CheckoutSessionRepository.js';
import type { PlanRepository } from '../../plans/domain/PlanRepository.js';
import type { ProductRepository } from '../../products/domain/ProductRepository.js';
import type { ProviderPriceRepository } from '../../provider-mappings/domain/ProviderPriceRepository.js';
import type { BillingProviderRegistry } from '../../providers/domain/BillingProviderRegistry.js';
import type { SubscriptionRepository } from '../../subscriptions/domain/SubscriptionRepository.js';
import { parseProviderPeriodEnd } from '../../subscriptions/domain/ProviderPeriod.js';
import type { EntitlementRepository } from '../../entitlements/domain/EntitlementRepository.js';

@injectable()
export class CreateCheckoutSessionUseCase {
  constructor(
    @inject(TYPES.PlanRepository) private readonly plans: PlanRepository,
    @inject(TYPES.EntitlementRepository) private readonly entitlements: EntitlementRepository,
    @inject(TYPES.ProductRepository) private readonly products: ProductRepository,
    @inject(TYPES.ProviderMappingRepository) private readonly mappings: ProviderPriceRepository,
    @inject(TYPES.AccountRepository) private readonly accounts: BillingAccountRepository,
    @inject(TYPES.CheckoutSessionRepository) private readonly checkoutSessions: CheckoutSessionRepository,
    @inject(TYPES.BillingProviderRegistry) private readonly providers: BillingProviderRegistry,
    @inject(TYPES.SubscriptionRepository) private readonly subscriptions: SubscriptionRepository,
    @inject(TYPES.MetricsService) private readonly metrics: MetricsService,
    @inject(TYPES.ReturnDestinations) private readonly returnDestinations: ReturnDestinations,
    @inject(TYPES.CheckoutCreationService) private readonly creation: CheckoutCreationService,
    @inject(TYPES.ProviderOperationEnvironments) private readonly environments: ProviderOperationEnvironments
  ) {}

  async execute(productCode: string, input: CheckoutSessionRequest) {
    const destinations = this.returnDestinations[productCode] ?? [];
    if (
      !isApprovedReturnDestination(input.successUrl, destinations) ||
      !isApprovedReturnDestination(input.cancelUrl, destinations)
    ) {
      badRequest('Return destination is not approved for this product.', 'billing_return_url_invalid');
    }
    const plan = await this.plans.find(productCode, input.planCode);
    if (!plan || !plan.enabled || !plan.public) notFound('Plan not found.');
    if (plan.billingInterval === 'free') badRequest('Free plans do not require Checkout.');
    if (plan.billingInterval === 'usage') badRequest('Usage-based Checkout is not implemented yet.');
    const mode = plan.billingInterval === 'one_time' ? 'payment' : 'subscription';

    const entitlements = await this.entitlements.list(productCode, input.planCode);
    if (entitlements.length === 0) {
      serviceUnavailable(
        'Billing catalog configuration is incomplete for this plan. Try again shortly.',
        'billing_catalog_incomplete'
      );
    }

    const product = await this.products.findByCode(productCode);
    if (!product || !product.enabled) notFound('Product not found.');

    const providerCode = input.provider ?? product.defaultProvider;
    rejectNativeCheckout(providerCode);
    this.providers.getProvider(providerCode);
    const priceVariantCode = input.priceVariantCode ?? 'default';
    const currency = input.currency ?? 'usd';
    const mapping = await this.mappings.findActiveMapping(
      productCode,
      input.planCode,
      providerCode,
      priceVariantCode,
      currency
    );
    if (!mapping) badRequest('No active provider price mapping exists for this plan.');

    const account = await this.accounts.upsert({
      productCode,
      accountId: input.accountId,
      accountType: input.accountType,
      email: input.email,
      displayName: input.displayName
    });
    if (mode === 'subscription') {
      await this.ensureNoActiveSubscription(productCode, input.accountId);
    }

    const billingAccountId = Number(account.id);
    const requestHash = hashCheckoutRequest({
      accountId: input.accountId,
      accountType: input.accountType,
      planCode: input.planCode,
      provider: mapping.provider,
      priceVariantCode,
      currency,
      mode,
      successUrl: input.successUrl,
      cancelUrl: input.cancelUrl
    });
    if (input.idempotencyKey) {
      const existing = await this.checkoutSessions.findByIdempotencyKey(productCode, input.idempotencyKey);
      if (existing) {
        if (existing.request_hash !== requestHash)
          conflict('This checkout idempotency key was already used with different checkout parameters.');
        if (existing.status === 'created' && existing.checkout_url && existing.provider_session_id) {
          return {
            provider: mapping.provider,
            checkoutUrl: String(existing.checkout_url),
            providerSessionId: String(existing.provider_session_id),
            expiresAt: existing.expires_at ? toIso(existing.expires_at) : undefined
          };
        }
        if (existing.status === 'pending' && existing.creation_json) return this.requireRecovered(Number(existing.id));
        conflict('This checkout idempotency key is already being processed.');
      }
    }
    const checkoutRequestId = uuidv7();
    const paymentStatementLabel = mode === 'payment'
      ? CheckoutStatementLabel.fromMetadata(mapping.metadata)
      : undefined;
    const providerIdempotencyKey = checkoutRequestId;
    const checkoutSession = await this.checkoutSessions.create({
      checkoutRequestId,
      billingAccountId,
      productCode,
      planCode: input.planCode,
      provider: mapping.provider,
      priceVariantCode,
      currency,
      checkoutMode: mode,
      callerIdempotencyKey: input.idempotencyKey,
      requestHash,
      providerIdempotencyKey,
      request: input,
      creation: {
        productCode,
        billingAccountId,
        accountGeneration: Number(account.lifecycle_generation),
        provider: mapping.provider,
        environment: this.environments[mapping.provider]!,
        customer: {
          billingAccountId,
          email: input.email,
          displayName: input.displayName,
          metadata: {
            product_code: productCode,
            account_id: input.accountId,
            account_type: input.accountType,
            account_generation: String(account.lifecycle_generation)
          }
        },
        checkout: {
          mode,
          billingAccountId,
          providerProductId: mapping.providerProductId,
          providerPriceId: mapping.providerPriceId,
          unitAmount: mapping.unitAmount,
          currency: mapping.currency,
          successUrl: input.successUrl,
          cancelUrl: input.cancelUrl,
          ...(paymentStatementLabel ? { paymentStatementLabel } : {}),
          metadata: {
            billing_account_id: String(billingAccountId),
            product_code: productCode,
            account_id: input.accountId,
            account_type: input.accountType,
            account_generation: String(account.lifecycle_generation),
            plan_code: input.planCode,
            provider: providerCode,
            price_variant_code: priceVariantCode,
            currency
          }
        }
      }
    });
    const session = await this.requireRecovered(Number(checkoutSession.id));

    this.metrics.recordCheckoutCreated({ productCode, provider: mapping.provider, planCode: input.planCode });
    return session;
  }

  private async requireRecovered(id: number) {
    const session = await this.creation.recover(id);
    if (!session) conflict('This checkout is no longer available.');
    return session;
  }

  private async ensureNoActiveSubscription(productCode: string, accountId: string): Promise<void> {
    const current = await this.subscriptions.findStatusForAccount(productCode, accountId);
    const status = typeof current?.status === 'string' ? current.status.toLowerCase() : '';
    if (status === 'active' || status === 'trialing') {
      const periodEnd = parseProviderPeriodEnd(current?.current_period_end);
      if (periodEnd && periodEnd.getTime() <= Date.now()) {
        return;
      }
      conflict(
        'An active subscription already exists for this account. Manage billing or refresh access before starting another checkout.'
      );
    }
  }
}

function rejectNativeCheckout(provider: BillingProvider): void {
  if (provider === 'apple') {
    badRequest(
      'Apple In-App Purchase uses StoreKit-native purchase flow. Verify Apple transactions with /internal/apple/transactions/verify.'
    );
  }
  if (provider === 'google_play') {
    badRequest(
      'Google Play purchases use the native Play Billing flow. Verify purchases with /internal/google-play/purchases/verify.'
    );
  }
}

function hashCheckoutRequest(value: Record<string, unknown>): string {
  return createHash('sha256')
    .update(JSON.stringify(sortObject(value)))
    .digest('hex');
}

function sortObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortObject);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, sortObject(nested)])
  );
}
