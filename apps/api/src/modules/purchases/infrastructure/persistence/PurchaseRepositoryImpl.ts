import { UsageDao } from '../../../usage/infrastructure/persistence/UsageDao.js';
import type { Knex } from 'knex';
import type { PurchaseFulfillmentInput, PurchaseFulfillmentResult } from '../../domain/PurchaseFulfillment.js';
import { PurchaseFulfillmentDao } from './PurchaseFulfillmentDao.js';
import { ProductEventDao } from '../../../product-events/infrastructure/persistence/ProductEventDao.js';
import type { ProductEventOptions } from '../../../product-events/domain/ProductEventOptions.js';
import { matchingProductEventSubscribers } from '../../../product-events/domain/ProductEventSubscriberPolicy.js';
import type { PurchaseDto } from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { toPurchase } from '../../../shared/mappers.js';
import type { PurchaseCompleteInput, PurchaseLifecycleInput } from '../../application/PurchaseDtos.js';
import type { PurchaseListFilters, PurchaseRepository } from '../../domain/PurchaseRepository.js';
import { PurchaseDao } from './PurchaseDao.js';

@injectable()
export class PurchaseRepositoryImpl implements PurchaseRepository {
  constructor(
    @inject(TYPES.PurchaseDao) private readonly dao: PurchaseDao,
    @inject(TYPES.Knex) private readonly db: Knex,
    @inject(TYPES.ProductEventDao) private readonly events: ProductEventDao,
    @inject(TYPES.ProductEventOptions) private readonly eventOptions: ProductEventOptions
  ) {}

  async fulfillCheckout(input: PurchaseFulfillmentInput): Promise<PurchaseFulfillmentResult> {
    return new PurchaseFulfillmentDao(this.db).fulfill(input, async (trx, result) => {
      const grant = result.creditGrant;
      const subscribers = matchingProductEventSubscribers(
        this.eventOptions.subscribers,
        input.purchase.productCode,
        'ai_credits.granted'
      );
      if (!grant || !this.eventOptions.enabled || !subscribers.length) return null;
      const balances = await new UsageDao(trx).creditBalances(
        input.purchase.productCode,
        input.purchase.billingAccountId,
        grant.meterCode
      );
      const resourceId =
        input.purchase.provider === 'apple'
          ? input.purchase.providerEnvironment + ':' + input.purchase.providerCheckoutSessionId
          : input.purchase.providerCheckoutSessionId;
      const resourceType =
        input.checkoutId !== null
          ? 'checkout_session'
          : input.purchase.provider === 'apple'
            ? 'transaction'
            : 'purchase';
      const stored = await this.events.insertEventWithDeliveriesInTransaction(
        trx,
        {
          productCode: input.purchase.productCode,
          billingAccountId: input.purchase.billingAccountId,
          eventType: 'ai_credits.granted',
          idempotencyKey: 'ai_credits.granted:' + input.purchase.provider + ':' + resourceId,
          source: { provider: input.purchase.provider, resourceType, resourceId },
          payload: {
            planCode: input.purchase.planCode,
            creditsGranted: grant.originalAmount,
            grantId: grant.id,
            grantType: grant.grantType,
            grantCreatedAt: grant.createdAt,
            purchasedCreditsRemaining: balances.purchasedTopUpRemaining,
            totalCreditsAvailable: balances.totalRemaining
          }
        },
        subscribers,
        this.eventOptions.delivery.maxAttempts
      );
      return stored.event.eventId;
    });
  }

  async listRecent(filters?: PurchaseListFilters): Promise<PurchaseDto[]> {
    return (await this.dao.listRecent(filters)).map(toPurchase);
  }

  async findById(id: string | number): Promise<PurchaseDto | null> {
    const row = await this.dao.findById(id);
    return row ? toPurchase(row) : null;
  }

  async findByProviderSession(
    provider: string,
    providerCheckoutSessionId: string,
    providerEnvironment?: string
  ): Promise<PurchaseDto | null> {
    const row = await this.dao.findByProviderSession(provider, providerCheckoutSessionId, providerEnvironment);
    return row ? toPurchase(row) : null;
  }

  async findByProviderPayment(
    provider: string,
    input: { providerPaymentIntentId?: string | null | undefined; providerChargeId?: string | null | undefined }
  ): Promise<PurchaseDto | null> {
    const row = await this.dao.findByProviderPayment(provider, input);
    return row ? toPurchase(row) : null;
  }

  async upsertCompleted(input: PurchaseCompleteInput): Promise<PurchaseDto> {
    return this.db.transaction(async (transaction) => {
      const dao = new PurchaseDao(transaction);
      await dao.lockAccount(input.billingAccountId);
      return toPurchase(await dao.upsertCompleted(input));
    });
  }

  async applyLifecycleEvent(input: PurchaseLifecycleInput): Promise<PurchaseDto | null> {
    const row = await this.dao.applyLifecycleEvent(input);
    return row ? toPurchase(row) : null;
  }
}
