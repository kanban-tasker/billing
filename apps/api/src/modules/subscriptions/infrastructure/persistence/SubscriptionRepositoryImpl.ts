import { inject, injectable } from 'inversify';
import type { Knex } from 'knex';
import type {
  ProviderSubscriptionLifecycleInput,
  ProviderSubscriptionLifecycleResult,
  SubscriptionRepository
} from '../../domain/SubscriptionRepository.js';
import { TYPES } from '../../../../di/types.js';
import { parseJson } from '../../../../db/knex.js';
import { toIso } from '../../../shared/mappers.js';
import { SubscriptionDao } from './SubscriptionDao.js';
import type { SubscriptionListFilters } from '../../domain/SubscriptionRepository.js';
import { parseProviderPeriodEnd } from '../../domain/ProviderPeriod.js';
import { ProductEventDao } from '../../../product-events/infrastructure/persistence/ProductEventDao.js';
import type { ProductEventOptions } from '../../../product-events/domain/ProductEventOptions.js';
import { matchingProductEventSubscribers } from '../../../product-events/domain/ProductEventSubscriberPolicy.js';

function toSubscription(row: any, observedAt?: number) {
  const end = parseProviderPeriodEnd(row.current_period_end);
  return {
    id: row.id,
    billingAccountId: row.billing_account_id,
    productCode: row.product_code,
    planCode: row.plan_code,
    planDisplayName: row.plan_display_name ?? null,
    billingInterval: row.billing_interval ?? null,
    billingType: 'Subscription',
    externalAccountId: row.external_account_id ?? null,
    externalAccountType: row.external_account_type ?? null,
    accountEmail: row.account_email ?? null,
    accountDisplayName: row.account_display_name ?? null,
    provider: row.provider,
    providerEnvironment: row.provider_environment ?? null,
    providerSubscriptionId: row.provider_subscription_id,
    status: row.status,
    currentPeriodStart: row.current_period_start ? toIso(row.current_period_start) : null,
    currentPeriodEnd: end?.toISOString() ?? (row.current_period_end ? toIso(row.current_period_end) : null),
    // This one period can be over while another subscription or grant still gives access.
    // Preserve the provider status and its filters. Never persist a transition on read.
    ...(observedAt === undefined ? {} : { periodExpired: end !== null && end.getTime() <= observedAt }),
    cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
    rawProviderStatus: row.raw_provider_status,
    metadata: parseJson(row.metadata_json, {}),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

@injectable()
export class SubscriptionRepositoryImpl implements SubscriptionRepository {
  constructor(
    @inject(TYPES.SubscriptionDao) private readonly dao: SubscriptionDao,
    @inject(TYPES.ProductEventDao) private readonly productEventDao: ProductEventDao,
    @inject(TYPES.ProductEventOptions) private readonly productEventOptions: ProductEventOptions
  ) {}

  async listRecent(filters?: SubscriptionListFilters) {
    const rows = await this.dao.listRecent(filters);
    const now = Date.now();
    return rows.map(row => toSubscription(row, now));
  }

  async findById(id: string | number): Promise<Record<string, unknown> | null> {
    const row = await this.dao.findById(id);
    return row ? toSubscription(row, Date.now()) : null;
  }

  async findByProvider(provider: string, providerSubscriptionId: string, providerEnvironment?: string): Promise<Record<string, unknown> | null> {
    const row = await this.dao.findByProvider(provider, providerSubscriptionId, providerEnvironment);
    return row ? toSubscription(row) : null;
  }

  findActiveForAccount(productCode: string, accountId: string): Promise<Record<string, unknown> | undefined> {
    return this.dao.findActiveForAccount(productCode, accountId);
  }

  findStatusForAccount(productCode: string, accountId: string): Promise<Record<string, unknown> | undefined> {
    return this.dao.findStatusForAccount(productCode, accountId);
  }

  listForAccount(productCode: string, accountId: string): Promise<Record<string, unknown>[]> {
    return this.dao.listForAccount(productCode, accountId);
  }

  cancelActiveForAccount(productCode: string, accountId: string): Promise<Record<string, unknown>[]> {
    return this.dao.cancelActiveForAccount(productCode, accountId);
  }

  applyLifecycleTransition(input: ProviderSubscriptionLifecycleInput): Promise<ProviderSubscriptionLifecycleResult> {
    const event = input.activationEvent;
    const subscribers = event && this.productEventOptions.enabled
      ? matchingProductEventSubscribers(
          this.productEventOptions.subscribers,
          event.productCode,
          event.eventType
        )
      : [];
    const persistActivation = event && this.productEventOptions.enabled && subscribers.length > 0
      ? async (transaction: Knex.Transaction) => {
          const result = await this.productEventDao.insertEventWithDeliveriesInTransaction(
            transaction,
            event,
            subscribers,
            this.productEventOptions.delivery.maxAttempts
          );
          return { eventId: result.event.eventId, created: result.created };
        }
      : undefined;
    return this.dao.applyLifecycleTransition(input, persistActivation);
  }
}
