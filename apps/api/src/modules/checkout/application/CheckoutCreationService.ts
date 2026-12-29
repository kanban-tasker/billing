import { createHash } from 'node:crypto';
import type { CreateProviderCustomerInput } from '@billing/core';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { conflict } from '../../../http/errors.js';
import type { BillingProviderRegistry } from '../../providers/domain/BillingProviderRegistry.js';
import { ProviderOperationService } from '../../providers/application/ProviderOperationService.js';
import type {
  ProviderOperationInput,
  ProviderOperationEnvironments
} from '../../providers/domain/ProviderOperationRepository.js';
import type { InternalBillingRepository } from '../../internal/domain/InternalBillingRepository.js';
import type { CheckoutCreation, RecoverableCheckout } from '../domain/CheckoutCreation.js';
import type { CheckoutSessionRepository } from '../domain/CheckoutSessionRepository.js';
import type { ReturnDestinations } from '../domain/ReturnDestinationPolicy.js';
import { isApprovedReturnDestination } from '../domain/ReturnDestinationPolicy.js';

export interface CheckoutResult {
  provider: CheckoutCreation['provider'];
  providerSessionId: string;
  checkoutUrl: string;
  expiresAt?: Date | null | undefined;
}

@injectable()
export class CheckoutCreationService {
  constructor(
    @inject(TYPES.CheckoutSessionRepository) private readonly sessions: CheckoutSessionRepository,
    @inject(TYPES.BillingProviderRegistry) private readonly providers: BillingProviderRegistry,
    @inject(TYPES.InternalBillingRepository) private readonly internal: InternalBillingRepository,
    @inject(TYPES.ProviderOperationService) private readonly operations: ProviderOperationService,
    @inject(TYPES.ProviderOperationEnvironments) private readonly environments: ProviderOperationEnvironments,
    @inject(TYPES.ReturnDestinations) private readonly destinations: ReturnDestinations
  ) {}

  async recover(id: number): Promise<CheckoutResult | null> {
    const record = await this.sessions.findRecoverable(id);
    if (!record || !['pending', 'created'].includes(record.status)) return null;
    const input = record.creation;
    if (this.environments[input.provider] !== input.environment) {
      conflict('The checkout belongs to another provider environment.', 'billing_operation_attention');
    }
    const approved = this.destinations[input.productCode] ?? [];
    if (
      !isApprovedReturnDestination(input.checkout.successUrl, approved) ||
      !isApprovedReturnDestination(input.checkout.cancelUrl, approved)
    ) {
      conflict('The saved checkout destinations are no longer approved.', 'billing_operation_attention');
    }
    const provider = this.providers.getProvider(input.provider);
    const customerId = await this.customer(record);
    const request = { ...input.checkout, providerCustomerId: customerId };
    return this.operations.execute(
      this.operation(record, 'checkout.create', record.identity, request),
      async (operation, signal) => {
        signal.throwIfAborted();
        const result = await provider.createCheckoutSession({ ...request, idempotencyKey: operation.providerKey });
        signal.throwIfAborted();
        await this.sessions.markCreated(id, result);
        return result;
      },
      decodeCheckout
    );
  }

  private async customer(record: RecoverableCheckout): Promise<string> {
    const input = record.creation;
    const stored = await this.internal.findProviderCustomerId(input.billingAccountId, input.provider);
    const request: CreateProviderCustomerInput = { ...input.customer, existingCustomerId: stored ?? undefined };
    const operationInput = this.operation(
      record,
      'customer.create',
      stored ? `mapped:${stored}:${record.identity}` : 'account-customer',
      request
    );
    // Contact edits do not create another customer intent. Recovery uses the first persisted request.
    operationInput.fingerprint = 'account-customer';
    return this.operations.execute(
      operationInput,
      async (operation, signal) => {
        signal.throwIfAborted();
        const saved = operation.input.request as CreateProviderCustomerInput;
        const customerId = await this.providers
          .getProvider(input.provider)
          .findOrCreateCustomer({ ...saved, idempotencyKey: operation.providerKey });
        signal.throwIfAborted();
        await this.internal.createProviderCustomer(input.billingAccountId, input.provider, customerId);
        return customerId;
      },
      (value) => {
        if (typeof value !== 'string' || !value) throw new Error('Stored provider customer result is invalid.');
        return value;
      }
    );
  }

  private operation(
    record: RecoverableCheckout,
    kind: 'customer.create' | 'checkout.create',
    identity: string,
    request: unknown
  ): ProviderOperationInput {
    const input = record.creation;
    return {
      productCode: input.productCode,
      billingAccountId: input.billingAccountId,
      accountGeneration: input.accountGeneration,
      provider: input.provider,
      environment: input.environment,
      kind,
      providerKey: kind === 'checkout.create' ? record.identity : undefined,
      scope: kind === 'customer.create' ? 'customer' : `checkout:${record.identity}`,
      identity,
      fingerprint: createHash('sha256').update(JSON.stringify(request)).digest('hex'),
      request,
      replayWindowMs: (input.provider === 'stripe' ? 23 : 5) * 60 * 60 * 1000
    };
  }
}

function decodeCheckout(value: unknown): CheckoutResult {
  if (!value || typeof value !== 'object') throw new Error('Stored checkout result is invalid.');
  const result = value as CheckoutResult;
  if (!result.providerSessionId || !result.checkoutUrl || !result.provider)
    throw new Error('Stored checkout result is incomplete.');
  return { ...result, expiresAt: result.expiresAt ? new Date(result.expiresAt) : null };
}
