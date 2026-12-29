import type { Knex } from 'knex';
import type { PurchaseFulfillmentInput, PurchaseFulfillmentResult } from '../../domain/PurchaseFulfillment.js';
import { PurchaseDao } from './PurchaseDao.js';
import { CheckoutSessionDao } from '../../../checkout/infrastructure/persistence/CheckoutSessionDao.js';
import { EntitlementGrantDao } from '../../../entitlement-grants/infrastructure/persistence/EntitlementGrantDao.js';
import { UsageDao } from '../../../usage/infrastructure/persistence/UsageDao.js';
import { toCreditGrant } from '../../../usage/infrastructure/persistence/UsageMappers.js';
import { TimelineDao } from '../../../timeline/infrastructure/persistence/TimelineDao.js';
import { toPurchase } from '../../../shared/mappers.js';
import { conflict } from '../../../../http/errors.js';

export class PurchaseFulfillmentDao {
  constructor(private readonly db: Knex) {}

  async fulfill(input: PurchaseFulfillmentInput,
    persistEvent: (trx: Knex.Transaction, result: PurchaseFulfillmentResult) => Promise<string | null>
  ): Promise<PurchaseFulfillmentResult> {
    return this.db.transaction(async trx => {
      const purchases = new PurchaseDao(trx);
      await purchases.lockAccount(input.purchase.billingAccountId);
      const checkouts = new CheckoutSessionDao(trx);
      const checkout = input.checkoutId === null ? null : await checkouts.findById(input.checkoutId);
      if (input.checkoutId === null && !['apple', 'google_play'].includes(input.purchase.provider)) conflict('Hosted fulfillment requires a checkout.');
      if (input.checkoutId !== null && (!checkout || checkout.status === 'account_deleted' || Number(checkout.billing_account_id) !== input.purchase.billingAccountId ||
          checkout.product_code !== input.purchase.productCode ||
          checkout.provider_session_id !== input.purchase.providerCheckoutSessionId)) {
        conflict('Checkout ownership does not match purchase.');
      }
      const existing = await purchases.findByProviderSession(input.purchase.provider, input.purchase.providerCheckoutSessionId, input.purchase.providerEnvironment ?? undefined);
      let row = await purchases.upsertCompleted(input.purchase);
      await purchases.recordPaymentRisk(Number(row.id), input.payment);
      row = (await purchases.findById(Number(row.id)))!;
      const result: PurchaseFulfillmentResult = {
        purchase: toPurchase(row), fulfilled: false, creditGrant: null, eventId: null
      };
      // Only explicit lifecycle operations may reinstate a reversed purchase.
      if (row.status !== 'completed' || await new EntitlementGrantDao(trx).hasRestrictedPurchaseGrant(Number(row.id))) return result;
      await new EntitlementGrantDao(trx).replaceForPurchase({
        billingAccountId: input.purchase.billingAccountId, purchaseId: Number(row.id),
        productCode: input.purchase.productCode, entitlements: input.entitlements
      });
      if (input.credit) {
        result.creditGrant = toCreditGrant(await new UsageDao(trx).grantCredits({
          ...input.credit, metadata: { ...input.credit.metadata, purchaseId: Number(row.id) }
        }));
      }
      if (input.checkoutId !== null) await checkouts.markCompleted(input.checkoutId);
      if (checkout ? checkout.status !== 'completed' : !existing) {
        await new TimelineDao(trx).append({
          productCode: input.purchase.productCode, billingAccountId: input.purchase.billingAccountId,
          category: 'purchase', eventType: input.purchase.provider + '.checkout.finalized',
          provider: input.purchase.provider, relatedResourceType: 'purchase', relatedResourceId: Number(row.id),
          summary: 'Checkout finalized for ' + input.purchase.planCode
        });
      }
      result.fulfilled = true;
      result.eventId = await persistEvent(trx, result);
      return result;
    });
  }
}
