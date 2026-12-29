import type { ProviderSubscriptionUpsertInput } from '../application/SubscriptionDtos.js';
import type { PublishProductEventInput } from '../../product-events/domain/ProductEventTypes.js';

export interface ProviderSubscriptionLifecycleInput {
  subscription: ProviderSubscriptionUpsertInput;
  sourceTransactionId: string;
  activationEvent?: PublishProductEventInput | undefined;
}

export interface ProviderSubscriptionLifecycleResult {
  status: string;
  subscriptionEntitled: boolean;
  stale: boolean;
  activated: boolean;
  activationEventId: string | null;
  /** The period was accepted, but an older or incomplete renewal update was ignored. */
  renewalIgnored?: boolean;
}

export class ConflictingActiveSubscriptionError extends Error {
  readonly code = 'conflicting_active_subscription';
}

export class ProviderSubscriptionEnvironmentConflictError extends Error {
  readonly code = 'provider_subscription_environment_conflict';

  constructor(provider: string, storedEnvironment: string, incomingEnvironment: string) {
    super(
      `Provider subscription environment for ${provider} cannot change from ${storedEnvironment} to ${incomingEnvironment}.`
    );
  }
}

export interface SubscriptionListFilters {
  billingAccountId?: number | undefined;
  externalAccountId?: string | undefined;
  search?: string | undefined;
  productCode?: string | undefined;
  planCode?: string | undefined;
  status?: string | undefined;
}

export interface SubscriptionRepository {
  listRecent(filters?: SubscriptionListFilters): Promise<unknown[]>;
  findById(id: string | number): Promise<Record<string, unknown> | null>;
  findByProvider(provider: string, providerSubscriptionId: string, providerEnvironment?: string): Promise<Record<string, unknown> | null>;
  findActiveForAccount(productCode: string, accountId: string): Promise<Record<string, unknown> | undefined>;
  findStatusForAccount(productCode: string, accountId: string): Promise<Record<string, unknown> | undefined>;
  listForAccount(productCode: string, accountId: string): Promise<Record<string, unknown>[]>;
  cancelActiveForAccount(productCode: string, accountId: string): Promise<Record<string, unknown>[]>;
  applyLifecycleTransition(input: ProviderSubscriptionLifecycleInput): Promise<ProviderSubscriptionLifecycleResult>;
}
