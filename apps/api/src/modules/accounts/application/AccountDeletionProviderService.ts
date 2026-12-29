import { createHash } from 'node:crypto';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { conflict } from '../../../http/errors.js';
import type { BillingProviderRegistry } from '../../providers/domain/BillingProviderRegistry.js';
import type { ProviderOperationEnvironments } from '../../providers/domain/ProviderOperationRepository.js';
import { ProviderOperationService } from '../../providers/application/ProviderOperationService.js';
import type { AccountDeletionProviderResult, AccountDeletionProviderStep } from '../domain/AccountDeletionProviderStep.js';

@injectable()
export class AccountDeletionProviderService {
  constructor(
    @inject(TYPES.BillingProviderRegistry) private readonly providers: BillingProviderRegistry,
    @inject(TYPES.ProviderOperationService) private readonly operations: ProviderOperationService,
    @inject(TYPES.ProviderOperationEnvironments) private readonly environments: ProviderOperationEnvironments
  ) {}

  async execute(
    step: AccountDeletionProviderStep,
    deletionSignal?: AbortSignal
  ): Promise<AccountDeletionProviderResult> {
    deletionSignal?.throwIfAborted();

    if (step.kind === 'subscription.cancel' && (step.provider === 'apple' || step.provider === 'google_play')) {
      return this.warning(step, `${step.provider}_subscription_external_management_required`);
    }

    step = await this.resolveLegacyEnvironment(step, deletionSignal);

    if (!step.environment || step.environment === 'unknown' || this.environments[step.provider] !== step.environment) {
      conflict('Deletion provider environment requires review.', 'billing_operation_attention');
    }

    const provider = this.providers.getProvider(step.provider);

    if (step.kind === 'subscription.cancel' && !provider.cancelSubscription) {
      return this.warning(step, 'billing_provider_cancel_not_supported');
    }

    if (step.kind === 'customer.anonymize' && !provider.updateCustomerContact) {
      return this.warning(step, 'billing_provider_contact_anonymization_not_supported');
    }

    return this.operations.execute<AccountDeletionProviderResult>(
      {
        productCode: step.productCode,
        billingAccountId: step.billingAccountId,
        accountGeneration: step.accountGeneration,
        provider: step.provider,
        environment: step.environment,
        kind: step.kind === 'subscription.cancel' ? 'account-delete.subscription.cancel' : 'account-delete.customer.anonymize',
        deletionOperationId: step.deletionOperationId,
        scope: `${step.kind === 'subscription.cancel' ? 'subscription' : 'customer'}:${step.resourceId}`,
        identity: `${step.deletionOperationId}:${step.id}`,
        fingerprint: createHash('sha256').update(JSON.stringify(step.request)).digest('hex'),
        request: step.request,
        replayWindowMs: step.provider === 'stripe' ? 23 * 60 * 60 * 1000 : 0
      },
      async (operation, signal) => {
        deletionSignal?.throwIfAborted();
        signal.throwIfAborted();

        if (step.kind === 'subscription.cancel') {
          const result = await provider.cancelSubscription!({ ...step.request, idempotencyKey: operation.providerKey });

          deletionSignal?.throwIfAborted();
          signal.throwIfAborted();

          if (
            result.provider !== step.provider ||
            result.providerSubscriptionId !== step.request.providerSubscriptionId ||
            result.status !== 'canceled'
          ) {
            conflict('Provider cancellation was not confirmed.', 'billing_operation_attention');
          }

          return {
            kind: 'canceled',
            provider: step.provider,
            providerOperationId: operation.id,
            providerSubscriptionId: result.providerSubscriptionId,
            status: result.status,
            warningCode: null
          };
        }

        await provider.updateCustomerContact!({ ...step.request, idempotencyKey: operation.providerKey });

        deletionSignal?.throwIfAborted();
        signal.throwIfAborted();

        return {
          kind: 'anonymized',
          provider: step.provider,
          providerOperationId: operation.id,
          providerSubscriptionId: null,
          status: null,
          warningCode: null
        };
      },
      (value) => this.decode(value, step)
    );
  }

  private async resolveLegacyEnvironment(step: AccountDeletionProviderStep,
    signal?: AbortSignal): Promise<AccountDeletionProviderStep> {
    // Historical Stripe/PayPal subscription writers used "default". Never infer a
    // financial environment from current configuration alone or rewrite credit grant keys.
    if (step.environment !== 'default' || step.kind !== 'subscription.cancel') return step;
    const provider = this.providers.getProvider(step.provider);
    if (!provider.verifiedSubscriptionEnvironment) return step;
    const environment = await provider.verifiedSubscriptionEnvironment({
      providerSubscriptionId: step.request.providerSubscriptionId,
      billingAccountId: step.billingAccountId, productCode: step.productCode
    });
    signal?.throwIfAborted();
    return environment ? { ...step, environment } : step;
  }

  private warning(step: AccountDeletionProviderStep, warningCode: string): AccountDeletionProviderResult {
    return {
      kind: 'warning',
      provider: step.provider,
      providerOperationId: null,
      providerSubscriptionId: step.kind === 'subscription.cancel' ? step.request.providerSubscriptionId : null,
      status: null,
      warningCode
    };
  }

  private decode(value: unknown, step: AccountDeletionProviderStep): AccountDeletionProviderResult {
    if (!value || typeof value !== 'object')
      throw new Error('Stored deletion provider outcome is invalid.');

    const result = value as AccountDeletionProviderResult;

    if (
      result.provider !== step.provider ||
      typeof result.providerOperationId !== 'string' ||
      (step.kind === 'subscription.cancel' && (
        result.kind !== 'canceled' ||
        result.status !== 'canceled' ||
        result.providerSubscriptionId !== step.request.providerSubscriptionId
      )) ||
      (step.kind === 'customer.anonymize' && result.kind !== 'anonymized')
    ) {
      throw new Error('Stored deletion provider outcome does not match the accepted step.');
    }

    return result;
  }
}
