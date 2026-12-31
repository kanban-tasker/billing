import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import sinon from 'sinon';
import Stripe from 'stripe';
import request from 'supertest';
import { CheckoutSessionDao } from '../../src/modules/checkout/infrastructure/persistence/CheckoutSessionDao.js';
import { createApp } from '../../src/app.js';
import { configService } from '../../src/config.js';
import { createContainer } from '../../src/di/inversify.config.js';
import { TYPES } from '../../src/di/types.js';
import { StripeProviderAdapter } from '../../src/modules/providers/infrastructure/stripe/StripeProviderAdapter.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

async function localStripe(client: 'sqlite' | 'pg') {
  const { first: db, second, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
  const sandbox = sinon.createSandbox();
  try {
    const secret = randomUUID();
    const getSetting = sandbox.stub(configService, 'getOptionalString').callThrough();
    getSetting.withArgs('stripe.webhookSecret').returns(secret);
    // Only the SDK's local webhook operations are used. No account or network API is configured.
    const stripe = new Stripe('offline-test');
    const adapter = new StripeProviderAdapter(stripe);
    const registry = {
      getProvider: () => ({
        verifyWebhook: adapter.verifyWebhook.bind(adapter),
        finalizeCheckoutSession: async ({ providerSessionId }: { providerSessionId: string }) => {
          if (providerSessionId === 'cs_late') {
            return {
              status: 'active',
              subscription: { providerSubscriptionId: 'sub_local', status: 'active', metadata: {} }
            };
          }
          expect(providerSessionId).to.equal('cs_demo');
          return {
            status: 'complete',
            capture: {
              status: 'COMPLETED', providerPaymentIntentId: 'pi_demo', providerChargeId: 'ch_demo',
              amount: 500, currency: 'usd', raw: {}
            }
          };
        }
      })
    };
    const app = async (connection: typeof db) => {
      const container = createContainer();
      await container.unbind(TYPES.Knex);
      container.bind(TYPES.Knex).toConstantValue(connection);
      await container.unbind(TYPES.BillingProviderRegistry);
      container.bind(TYPES.BillingProviderRegistry).toConstantValue(registry);
      await container.unbind(TYPES.EntitlementRepository);
      container.bind(TYPES.EntitlementRepository).toConstantValue({
        list: async (_product: string, plan: string) => [
          { featureKey: plan === 'pack' ? 'usage.ai_credits.topup' : 'usage.ai_credits.monthly', value: { type: 'number', value: 10 } }
        ]
      });
      return createApp(container);
    };

    for (const [id, product] of [[1, 'notes'], [2, 'boards']] as const) {
      await db('billing_products').insert({ product_code: product, name: product, default_provider: 'stripe' });
      await db('billing_accounts').insert({
        id, product_code: product, external_account_id: 'demo', external_account_type: 'user'
      });
    }
    let server = await app(db);
    const send = (id: string, type: string, object: object) => {
      const payload = JSON.stringify({ id, type, data: { object } });
      const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
      return request(server).post('/stripe/webhook').type('json').set('stripe-signature', signature).send(payload).expect(200);
    };
    return {
      db,
      send,
      restart: async () => { server = await app(second); },
      dispose: async () => {
        sandbox.restore();
        await cleanup();
      }
    };
  } catch (error) {
    sandbox.restore();
    await cleanup();
    throw error;
  }
}

for (const client of ['sqlite', 'pg'] as const) {
  const suite = client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe;

  suite(`Local Stripe webhook delivery on ${client}`, function () {
    this.timeout(30000);

    it('deduplicates signed deliveries and keeps a canceled period closed across restarts and late updates', async () => {
      const { db, send, restart, dispose } = await localStripe(client);
      try {
        const now = Math.floor(Date.now() / 1000);
        const month = 30 * 86400;
        const deliver = (id: string, type: string, offset: number, cancel = false, subscriptionId = 'sub_local') => {
          const subscription = {
            id: subscriptionId, status: type === 'deleted' ? 'canceled' : 'active',
            metadata: { product_code: 'notes', billing_account_id: '1', account_id: 'demo', plan_code: 'plus' },
            items: { data: [{ current_period_start: now + offset, current_period_end: now + offset + month }] },
            cancel_at_period_end: cancel
          };
          return send(id, 'customer.subscription.' + type, subscription);
        };
        const current = () => db('billing_subscriptions').where({ provider_subscription_id: 'sub_local' }).first();

        const checkouts = new CheckoutSessionDao(db);
        const session = await checkouts.create({
          checkoutRequestId: randomUUID(), provider: 'stripe', billingAccountId: 1, productCode: 'notes',
          planCode: 'plus', checkoutMode: 'subscription', priceVariantCode: 'default', currency: 'usd',
          requestHash: randomUUID(), providerIdempotencyKey: randomUUID(), request: {}
        });
        await checkouts.markCreated(Number(session.id), { providerSessionId: 'cs_late', checkoutUrl: 'https://example.invalid/checkout' });
        await deliver('evt_creation', 'created', -month);
        await deliver('evt_renewal', 'updated', 0);
        await deliver('evt_cancel_at_end', 'updated', 0, true);
        expect((await current()).status).to.equal('active');
        expect(Boolean((await current()).cancel_at_period_end)).to.equal(true);
        await restart();
        expect((await deliver('evt_renewal', 'updated', 0)).body.duplicate).to.equal(true);
        expect(Boolean((await current()).cancel_at_period_end)).to.equal(true);
        await deliver('evt_resume', 'updated', 0);
        expect(Boolean((await current()).cancel_at_period_end)).to.equal(false);
        await deliver('evt_delete', 'deleted', 0);
        expect((await current()).status).to.equal('canceled');
        const canceledHistory = await db('billing_account_timeline_events').select('id').orderBy('id');
        await deliver('evt_delayed_active', 'updated', 0);
        await deliver('evt_delayed_schedule', 'updated', 0, true);
        await send('evt_late_checkout', 'checkout.session.completed', {
          id: 'cs_late', metadata: { product_code: 'notes', billing_account_id: '1', account_id: 'demo', plan_code: 'plus' }
        });
        expect((await checkouts.findById(Number(session.id)))?.status).to.equal('completed');
        expect(await db('billing_account_timeline_events').select('id').orderBy('id')).to.deep.equal(canceledHistory);
        expect((await current()).status).to.equal('canceled');
        expect(await db('billing_subscriptions')).to.have.length(1);
        expect(await db('billing_credit_grants').where({ product_code: 'notes' })).to.have.length(2);
        await assertGrantHistory(db, 'monthly_subscription', 2);
        await deliver('evt_repurchase', 'created', 0, false, 'sub_new');
        const replacement = () => db('billing_subscriptions').where({ provider_subscription_id: 'sub_new' }).first();
        expect((await replacement()).status).to.equal('active');
        // A custom end date can shorten the new term. The old full-length snapshot can arrive later.
        await deliver('evt_early_end', 'deleted', -100, false, 'sub_new');
        await deliver('evt_prior_term', 'updated', 0, false, 'sub_new');
        expect((await replacement()).status).to.equal('canceled');
        expect(await db('billing_credit_grants').where({ product_code: 'notes' })).to.have.length(3);
        await assertGrantHistory(db, 'monthly_subscription', 3);
        expect(await db('billing_credit_grants').where({ product_code: 'boards' })).to.have.length(0);
      } finally {
        await dispose();
      }
    });

    it('keeps checkout and a full refund idempotent after redelivery and restart', async () => {
      const { db, send, restart, dispose } = await localStripe(client);
      try {
        await db('billing_plans').insert({
          product_code: 'notes', plan_code: 'pack', display_name: 'Pack',
          billing_interval: 'one_time', purchase_entitlement_policy: 'revoke_on_full_refund'
        });
        const dao = new CheckoutSessionDao(db);
        const row = await dao.create({
          checkoutRequestId: randomUUID(), provider: 'stripe', billingAccountId: 1, productCode: 'notes',
          planCode: 'pack', checkoutMode: 'payment', priceVariantCode: 'default', currency: 'usd',
          requestHash: randomUUID(), providerIdempotencyKey: randomUUID(), request: {}
        });
        await dao.markCreated(Number(row.id), { providerSessionId: 'cs_demo', checkoutUrl: 'https://example.invalid/checkout' });
        const session = {
          id: 'cs_demo', metadata: { product_code: 'notes', billing_account_id: '1', account_id: 'demo', plan_code: 'pack' }
        };
        const refund = { id: 're_demo', payment_intent: 'pi_demo', charge: 'ch_demo', status: 'succeeded', amount: 500, currency: 'usd' };
        await send('evt_purchase', 'checkout.session.completed', session);
        expect((await send('evt_purchase', 'checkout.session.completed', session)).body.duplicate).to.equal(true);
        const grant = await db('billing_credit_grants').first();
        expect(grant.source_id).to.equal('stripe:default:ch_demo');
        expect(Number(grant.remaining_amount)).to.equal(10);
        await send('evt_refund', 'refund.created', refund);
        await restart();
        await send('evt_refund_updated', 'refund.updated', refund);
        await send('evt_redelivery', 'checkout.session.completed', session);
        expect(await db('billing_purchases')).to.have.length(1);
        const purchase = await db('billing_purchases').first();
        expect(purchase.status).to.equal('refunded');
        expect(Number(purchase.refunded_amount)).to.equal(500);
        expect(await db('billing_credit_grants')).to.have.length(1);
        await assertGrantHistory(db, 'purchased_topup', 1);
        expect(Number((await db('billing_credit_grants').where({ id: grant.id }).first()).remaining_amount)).to.equal(0);
      } finally {
        await dispose();
      }
    });
  });
}

async function assertGrantHistory(db: Knex, kind: string, count: number) {
  const where = { product_code: 'notes', event_type: 'credit_grant.' + kind };
  const entries = await db('billing_account_timeline_events').where(where);
  const feed = await db('billing_activity_events').where(where);
  expect(entries).to.have.length(count);
  expect(feed).to.have.length(count);
  expect(feed.every(row => row.activity_type === 'credit_grant')).to.equal(true);
  expect(new Set(feed.map(row => row.related_resource_id)).size).to.equal(count);
}
