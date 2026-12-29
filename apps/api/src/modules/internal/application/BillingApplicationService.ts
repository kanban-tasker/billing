import type {
  BillingAccountDeletionRequestDto,
  BillingAccountDeletionResultDto,
  CheckoutSessionRequest,
  FinalizeCheckoutSessionRequest,
  FinalizeCheckoutSessionResponse,
  EntitlementsDto,
  PlanDto,
  PortalSessionRequest
} from '@billing/types';
import { inject, injectable, optional } from 'inversify';
import { AccountDeletionLegacyAdmissionBridge } from '../../accounts/application/AccountDeletionLegacyAdmissionBridge.js';
import { TYPES } from '../../../di/types.js';
import { CreateCheckoutSessionUseCase } from '../../checkout/application/CreateCheckoutSessionUseCase.js';
import { FinalizeCheckoutSessionUseCase } from '../../checkout/application/FinalizeCheckoutSessionUseCase.js';
import { ResolveEntitlementsUseCase } from '../../entitlements/application/ResolveEntitlementsUseCase.js';
import type { EntitlementRepository } from '../../entitlements/domain/EntitlementRepository.js';
import type { PlanRepository } from '../../plans/domain/PlanRepository.js';
import type { ProductRepository } from '../../products/domain/ProductRepository.js';
import { CreatePortalSessionUseCase } from '../../portal/application/CreatePortalSessionUseCase.js';
import type { ProviderPriceRepository } from '../../provider-mappings/domain/ProviderPriceRepository.js';
import { GetBillingStatusUseCase } from '../../subscriptions/application/GetBillingStatusUseCase.js';
import type { ProviderSubscriptionUpsertInput } from '../../subscriptions/application/SubscriptionDtos.js';
import type { ProviderSubscriptionLifecycleResult, SubscriptionRepository } from '../../subscriptions/domain/SubscriptionRepository.js';
import { UsageService } from '../../usage/application/UsageService.js';
import { AccountDao } from '../../accounts/infrastructure/persistence/AccountDao.js';
import type { InternalBillingRepository } from '../domain/InternalBillingRepository.js';
import type { BillingProviderRegistry } from '../../providers/domain/BillingProviderRegistry.js';
import { TimelineService } from '../../timeline/application/TimelineService.js';
import { ProductEventService } from '../../product-events/application/ProductEventService.js';
import type { ReviewAccessRepository } from '../../review-access/domain/ReviewAccessRepository.js';

@injectable()
export class BillingApplicationService {
  constructor(
    @inject(TYPES.PlanRepository) private readonly plans: PlanRepository,
    @inject(TYPES.ProviderMappingRepository) private readonly mappings: ProviderPriceRepository,
    @inject(TYPES.EntitlementRepository) private readonly entitlements: EntitlementRepository,
    @inject(TYPES.SubscriptionRepository) private readonly subscriptions: SubscriptionRepository,
    @inject(TYPES.GetBillingStatusUseCase) private readonly getBillingStatusUseCase: GetBillingStatusUseCase,
    @inject(TYPES.ResolveEntitlementsUseCase) private readonly resolveEntitlementsUseCase: ResolveEntitlementsUseCase,
    @inject(TYPES.CreateCheckoutSessionUseCase) private readonly createCheckoutSessionUseCase: CreateCheckoutSessionUseCase,
    @inject(TYPES.FinalizeCheckoutSessionUseCase) private readonly finalizeCheckoutSessionUseCase: FinalizeCheckoutSessionUseCase,
    @inject(TYPES.CreatePortalSessionUseCase) private readonly createPortalSessionUseCase: CreatePortalSessionUseCase,
    @inject(TYPES.UsageService) private readonly usage: UsageService,
    @inject(TYPES.AccountDao) private readonly accounts: AccountDao,
    @inject(TYPES.InternalBillingRepository) private readonly internalBilling: InternalBillingRepository,
    @inject(TYPES.BillingProviderRegistry) private readonly providers: BillingProviderRegistry,
    @inject(TYPES.TimelineService) private readonly timeline: TimelineService,
    @inject(TYPES.ProductEventService) private readonly productEvents: ProductEventService,
    @inject(TYPES.ReviewAccessRepository) private readonly reviewAccess: ReviewAccessRepository,
    @inject(TYPES.ProductRepository) private readonly products: ProductRepository,
    @inject(TYPES.AccountDeletionLegacyAdmissionBridge) @optional() private readonly deletion?: AccountDeletionLegacyAdmissionBridge
  ) {}

  async listPlans(productCode: string): Promise<{ productCode: string; plans: PlanDto[] }> {
    const [plans, activeMappings, product] = await Promise.all([
      this.plans.listPublic(productCode),
      this.mappings.listActiveByProduct(productCode),
      this.products.findByCode(productCode)
    ]);
    const mappings = activeMappings.filter(mapping => this.providers.isEnabled(mapping.provider));
    // A checkout that omits the provider always uses the product default, never another hosted mapping.
    const preferred = product?.enabled && (product.defaultProvider === 'stripe' || product.defaultProvider === 'paypal')
      ? product.defaultProvider : null;
    const native = mappings.filter(candidate => candidate.provider === 'apple' || candidate.provider === 'google_play');
    const planEntitlements = new Map<string, Record<string, unknown>>();
    await Promise.all(plans.map(async (plan) => {
      const entitlements = await this.entitlements.list(productCode, plan.planCode);
      planEntitlements.set(plan.planCode, Object.fromEntries(entitlements.map((entitlement) => [entitlement.featureKey, entitlement.value.value])));
    }));
    return {
      productCode,
      plans: plans.map((plan) => {
        // PayPal Orders use the local amount. Stripe and PayPal subscriptions use a provider price or plan ID.
        const needsAmount = preferred === 'paypal' && plan.billingInterval === 'one_time';
        const hosted = mappings.find(candidate => candidate.planCode === plan.planCode &&
          candidate.provider === preferred && candidate.priceVariantCode === 'default' && candidate.currency === 'usd' &&
          (!needsAmount || (candidate.unitAmount ?? 0) > 0));
        const mapping = hosted ??
          native.find(candidate => candidate.planCode === plan.planCode && candidate.priceVariantCode === 'default' && candidate.currency === 'usd') ??
          native.find(candidate => candidate.planCode === plan.planCode);
        const entitlements = planEntitlements.get(plan.planCode) ?? {};
        const checkoutAvailable = plan.billingInterval !== 'free' && plan.billingInterval !== 'usage' &&
          Object.keys(entitlements).length > 0 && Boolean(hosted);
        return {
          ...plan,
          checkoutAvailable,
          checkoutProvider: checkoutAvailable ? preferred : null,
          checkoutUnavailableReason: checkoutAvailable || plan.billingInterval === 'free'
            ? null
            : `${plan.displayName} checkout is not configured yet.`,
          currency: mapping?.currency ?? null,
          entitlements,
          unitAmount: mapping?.unitAmount ?? null
        };
      })
    };
  }

  async getStatus(productCode: string, accountId: string) {
    return this.getBillingStatusUseCase.execute(productCode, accountId);
  }

  async getEntitlements(productCode: string, accountId: string): Promise<EntitlementsDto> {
    return this.resolveEntitlementsUseCase.execute(productCode, accountId);
  }

  async createCheckoutSession(productCode: string, input: CheckoutSessionRequest) {
    return this.createCheckoutSessionUseCase.execute(productCode, input);
  }

  async finalizeCheckoutSession(productCode: string, input: FinalizeCheckoutSessionRequest): Promise<FinalizeCheckoutSessionResponse> {
    return this.finalizeCheckoutSessionUseCase.execute(productCode, input);
  }

  async createPortalSession(productCode: string, input: PortalSessionRequest) {
    return this.createPortalSessionUseCase.execute(productCode, input);
  }

  async updateAccountContact(
    productCode: string,
    input: { accountId: string; accountType: 'user' | 'team' | 'organization' | 'workspace'; email?: string | undefined; displayName?: string | undefined }
  ) {
    const account = await this.accounts.upsert({
      productCode,
      accountId: input.accountId,
      accountType: input.accountType,
      email: input.email,
      displayName: input.displayName
    });
    const billingAccountId = Number(account.id);
    const providerCustomers = await this.internalBilling.listProviderCustomers(billingAccountId);

    await Promise.all(providerCustomers.map(async (customer) => {
      const provider = this.providers.getProvider(customer.provider);
      await provider.updateCustomerContact?.({
        providerCustomerId: customer.providerCustomerId,
        email: input.email,
        displayName: input.displayName
      });
    }));

    return {
      productCode,
      accountId: input.accountId,
      email: input.email ?? account.email ?? null,
      displayName: input.displayName ?? account.display_name ?? null
    };
  }

  async deleteAccount(
    productCode: string,
    input: BillingAccountDeletionRequestDto
  ): Promise<BillingAccountDeletionResultDto> {
    if (!this.deletion)
      throw new Error('Durable account deletion is not configured.');

    return this.deletion.deleteAccount({ productCode, accountId: input.accountId, accountType: input.accountType });
  }

  async upsertSubscriptionFromProvider(input: ProviderSubscriptionUpsertInput): Promise<ProviderSubscriptionLifecycleResult> {
    const sourceResourceId = input.lifecycleSourceResourceId ?? input.providerSubscriptionId;
    const lifecycle = await this.subscriptions.applyLifecycleTransition({
      subscription: input,
      sourceTransactionId: sourceResourceId,
      activationEvent: {
        productCode: input.productCode,
        billingAccountId: input.billingAccountId,
        eventType: 'subscription.activated',
        idempotencyKey: `subscription.activated:${input.provider}:${sourceResourceId}`,
        source: {
          provider: input.provider,
          resourceType: input.lifecycleSourceResourceType ?? 'provider_event',
          resourceId: sourceResourceId
        },
        payload: {
          planCode: input.planCode,
          subscriptionId: input.providerSubscriptionId,
          activationTransactionId: sourceResourceId,
          status: input.status,
          currentPeriodStart: input.currentPeriodStart?.toISOString() ?? null,
          currentPeriodEnd: input.currentPeriodEnd?.toISOString() ?? null,
          cancelAtPeriodEnd: input.cancelAtPeriodEnd ?? false
        }
      }
    });
    if (lifecycle.activationEventId) {
      await this.productEvents.wakeDelivery(lifecycle.activationEventId);
    }
    if (lifecycle.subscriptionEntitled && !lifecycle.stale) {
      await this.usage.grantSubscriptionCredits({
        productCode: input.productCode,
        planCode: input.planCode,
        billingAccountId: input.billingAccountId,
        provider: input.provider,
        providerEnvironment: input.providerEnvironment ?? 'default',
        providerSubscriptionId: input.providerSubscriptionId,
        periodStart: input.currentPeriodStart,
        periodEnd: input.currentPeriodEnd,
        periodKey: input.currentPeriodKey
      });
    }
    return lifecycle;
  }
}
