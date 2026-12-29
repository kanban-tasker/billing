import { createHash, randomUUID } from 'node:crypto';
import type { BillingProvider } from '@billing/types';
import type {
  BillingProviderAdapter,
  CancelSubscriptionInput,
  ResumeSubscriptionInput,
  ChangeSubscriptionPlanInput
} from '@billing/core';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { badRequest, conflict, notFound } from '../../../http/errors.js';
import type { AuditLogRepository } from '../../audit-logs/domain/AuditLogRepository.js';
import type { BillingAccountRepository } from '../../accounts/domain/BillingAccountRepository.js';
import type { BillingProviderRegistry } from '../../providers/domain/BillingProviderRegistry.js';
import { ProviderOperationService } from '../../providers/application/ProviderOperationService.js';
import type {
  ProviderOperationInput,
  ProviderOperationEnvironments
} from '../../providers/domain/ProviderOperationRepository.js';
import type { ProviderPriceRepository } from '../../provider-mappings/domain/ProviderPriceRepository.js';
import type { AdminIdentity } from '../../service-auth/domain/AuthTypes.js';
import type { SubscriptionRepository } from '../../subscriptions/domain/SubscriptionRepository.js';
import type { TimelineService } from '../../timeline/application/TimelineService.js';
import { isApprovedReturnDestination, type ReturnDestinations } from '../../checkout/domain/ReturnDestinationPolicy.js';

interface ActionActor {
  subscriptionId: number;
  admin: AdminIdentity;
  ipAddress?: string | null | undefined;
  userAgent?: string | string[] | null | undefined;
}

interface PlanChange extends ActionActor {
  planCode: string;
  priceVariantCode?: string | undefined;
  currency?: string | undefined;
  returnUrl: string;
  cancelUrl: string;
}

type Mutation =
  | { kind: 'subscription.cancel'; request: CancelSubscriptionInput }
  | { kind: 'subscription.resume'; request: ResumeSubscriptionInput }
  | { kind: 'subscription.change'; request: ChangeSubscriptionPlanInput };

type SubscriptionIntent = Mutation & {
  actor: ActionActor;
  subscription: Record<string, unknown>;
  action: string;
  eventType: string;
  summary: string;
  targetPlanCode?: string | undefined;
};

@injectable()
export class SubscriptionActionService {
  constructor(
    @inject(TYPES.SubscriptionRepository) private readonly subscriptions: SubscriptionRepository,
    @inject(TYPES.ProviderMappingRepository) private readonly mappings: ProviderPriceRepository,
    @inject(TYPES.BillingProviderRegistry) private readonly providers: BillingProviderRegistry,
    @inject(TYPES.TimelineService) private readonly timeline: TimelineService,
    @inject(TYPES.AuditLogRepository) private readonly audit: AuditLogRepository,
    @inject(TYPES.AccountRepository) private readonly accounts: BillingAccountRepository,
    @inject(TYPES.ProviderOperationService) private readonly operations: ProviderOperationService,
    @inject(TYPES.ProviderOperationEnvironments) private readonly environments: ProviderOperationEnvironments,
    @inject(TYPES.ReturnDestinations) private readonly destinations: ReturnDestinations
  ) {}

  async cancelAtPeriodEnd(input: ActionActor) {
    const subscription = await this.requireSubscription(input.subscriptionId);
    if (subscription.status === 'canceled') conflict('Subscription is already canceled.');
    if (subscription.cancelAtPeriodEnd) conflict('Subscription is already scheduled to cancel at period end.');
    const provider = this.providers.getProvider(String(subscription.provider));
    if (!provider.cancelSubscription)
      badRequest(`Provider ${subscription.provider} does not support admin subscription cancellation.`);
    return this.start({
      kind: 'subscription.cancel',
      actor: input,
      subscription,
      request: {
        providerSubscriptionId: String(subscription.providerSubscriptionId),
        mode: 'period_end',
        metadata: {
          billing_subscription_id: String(subscription.id),
          product_code: String(subscription.productCode),
          plan_code: String(subscription.planCode)
        }
      },
      action: 'subscription.cancel.period_end',
      eventType: 'subscription.cancel_requested',
      summary: `Subscription cancellation scheduled for ${String(subscription.planCode)}`
    });
  }

  async resume(input: ActionActor) {
    const subscription = await this.requireSubscription(input.subscriptionId);
    const provider = this.providers.getProvider(String(subscription.provider));
    if (!provider.resumeSubscription)
      badRequest(`Provider ${subscription.provider} does not support admin subscription resume.`);
    return this.start({
      kind: 'subscription.resume',
      actor: input,
      subscription,
      request: { providerSubscriptionId: String(subscription.providerSubscriptionId) },
      action: 'subscription.resume',
      eventType: 'subscription.resume_requested',
      summary: `Subscription resume requested for ${String(subscription.planCode)}`
    });
  }

  async changePlan(input: PlanChange) {
    const subscription = await this.requireSubscription(input.subscriptionId);
    const productCode = String(subscription.productCode);
    const destinations = this.destinations[productCode] ?? [];
    if (
      !isApprovedReturnDestination(input.returnUrl, destinations) ||
      !isApprovedReturnDestination(input.cancelUrl, destinations)
    ) {
      badRequest('Return destination is not approved for this product.', 'billing_return_url_invalid');
    }
    const providerCode = String(subscription.provider);
    const mapping = await this.mappings.findActiveMapping(
      productCode,
      input.planCode,
      providerCode,
      input.priceVariantCode ?? 'default',
      input.currency ?? 'usd'
    );
    if (!mapping) badRequest('No active provider mapping exists for the requested plan.');
    const provider = this.providers.getProvider(providerCode);
    if (!provider.changeSubscriptionPlan)
      badRequest(`Provider ${providerCode} does not support admin subscription plan changes.`);
    return this.start({
      kind: 'subscription.change',
      actor: input,
      subscription,
      request: {
        providerSubscriptionId: String(subscription.providerSubscriptionId),
        providerPriceId: mapping.providerPriceId,
        returnUrl: input.returnUrl,
        cancelUrl: input.cancelUrl,
        metadata: {
          billing_subscription_id: String(subscription.id),
          product_code: productCode,
          plan_code: input.planCode
        }
      },
      action: 'subscription.change_plan',
      eventType: 'subscription.change_plan_requested',
      targetPlanCode: input.planCode,
      summary: `Subscription change requested from ${String(subscription.planCode)} to ${input.planCode}`
    });
  }

  async recover(operationId: string): Promise<void> {
    const operation = await this.operations.find(operationId);
    if (!operation || !operation.input.kind.startsWith('subscription.'))
      throw new Error('Subscription recovery operation is invalid.');
    await this.execute(operation.input);
  }

  private async requireSubscription(id: number): Promise<Record<string, unknown>> {
    const subscription = await this.subscriptions.findById(id);
    if (!subscription) notFound('Subscription was not found.');
    if (subscription.provider === 'apple') badRequest('Apple App Store subscriptions must be managed through Apple.');
    if (subscription.provider === 'google_play')
      badRequest('Google Play subscriptions must be managed through Google Play.');
    return subscription;
  }

  private async start(intent: SubscriptionIntent) {
    const subscription = intent.subscription;
    const billingAccountId = Number(subscription.billingAccountId);
    const account = await this.accounts.findById(billingAccountId);
    if (!account || account.deleted_at) conflict('The Billing account was deleted.', 'billing_account_changed');
    const provider = String(subscription.provider);
    const environment = this.environments[provider];
    if (!environment) conflict('Provider operation environment is unavailable.');
    return this.execute({
      productCode: String(subscription.productCode),
      billingAccountId,
      accountGeneration: Number(account.lifecycle_generation),
      provider,
      environment,
      kind: intent.kind,
      scope: `subscription:${subscription.id}`,
      // The existing admin contract has no caller key; a completed action does not collapse later user intent.
      identity: randomUUID(),
      fingerprint: createHash('sha256').update(JSON.stringify(intent.request)).digest('hex'),
      request: intent,
      replayWindowMs: provider === 'stripe' ? 23 * 60 * 60 * 1000 : 0,
      recoveryJobType: 'subscription-action.recover'
    });
  }

  private async execute(input: ProviderOperationInput): Promise<Record<string, unknown>> {
    if (this.environments[input.provider] !== input.environment)
      conflict('Subscription action belongs to another environment.', 'billing_operation_attention');
    const provider = this.providers.getProvider(input.provider);
    return this.operations.execute(
      input,
      async (operation, signal) => {
        const intent = operation.input.request as SubscriptionIntent;
        signal.throwIfAborted();
        const result = await this.invoke(provider, intent, operation.providerKey);
        signal.throwIfAborted();
        await this.record(intent, result, operation.id);
        return result;
      },
      (value) => {
        if (!value || typeof value !== 'object') throw new Error('Stored subscription action result is invalid.');
        return value as Record<string, unknown>;
      }
    );
  }

  private async invoke(
    provider: BillingProviderAdapter,
    intent: SubscriptionIntent,
    key: string
  ): Promise<Record<string, unknown>> {
    if (intent.kind === 'subscription.cancel' && provider.cancelSubscription) {
      return provider.cancelSubscription({ ...intent.request, idempotencyKey: key });
    }
    if (intent.kind === 'subscription.resume' && provider.resumeSubscription) {
      return provider.resumeSubscription({ ...intent.request, idempotencyKey: key });
    }
    if (intent.kind === 'subscription.change' && provider.changeSubscriptionPlan) {
      const approved = this.destinations[String(intent.subscription.productCode)] ?? [];
      if (
        !isApprovedReturnDestination(intent.request.returnUrl, approved) ||
        !isApprovedReturnDestination(intent.request.cancelUrl, approved)
      ) {
        conflict('Saved subscription destinations are no longer approved.', 'billing_operation_attention');
      }
      return provider.changeSubscriptionPlan({ ...intent.request, idempotencyKey: key });
    }
    badRequest('Provider does not support this subscription action.');
  }

  private async record(
    intent: SubscriptionIntent,
    result: Record<string, unknown>,
    operationId: string
  ): Promise<void> {
    const subscription = intent.subscription;
    await this.timeline.append({
      deduplicationKey: `subscription-operation:${operationId}`,
      productCode: String(subscription.productCode),
      billingAccountId: Number(subscription.billingAccountId),
      externalAccountId: typeof subscription.externalAccountId === 'string' ? subscription.externalAccountId : null,
      category: 'subscription',
      eventType: intent.eventType,
      provider: subscription.provider as BillingProvider,
      providerResourceId: String(subscription.providerSubscriptionId),
      relatedResourceType: 'subscription',
      relatedResourceId: subscription.id as string | number,
      summary: intent.summary,
      metadata: result
    });
    await this.audit.record({
      deduplicationKey: `subscription-operation:${operationId}`,
      admin: intent.actor.admin,
      action: intent.action,
      resourceType: 'subscription',
      resourceId: subscription.id as string | number,
      before: subscription,
      after: intent.targetPlanCode ? { ...result, planCode: intent.targetPlanCode } : result,
      ipAddress: intent.actor.ipAddress,
      userAgent: intent.actor.userAgent
    });
  }
}
