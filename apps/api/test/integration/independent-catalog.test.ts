import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import sinon from 'sinon';
import Stripe from 'stripe';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { configService } from '../../src/config.js';
import { createContainer } from '../../src/di/inversify.config.js';
import { TYPES } from '../../src/di/types.js';
import type { BillingApplicationService } from '../../src/modules/internal/application/BillingApplicationService.js';
import type { ProductEventService } from '../../src/modules/product-events/application/ProductEventService.js';
import type { ProductEventOptions } from '../../src/modules/product-events/domain/ProductEventOptions.js';
import type { ProductEventEnvelope } from '../../src/modules/product-events/domain/ProductEventTypes.js';
import { StripeProviderAdapter } from '../../src/modules/providers/infrastructure/stripe/StripeProviderAdapter.js';
import type { UsageService } from '../../src/modules/usage/application/UsageService.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

const catalog = JSON.parse(readFileSync(new URL('../../../../examples/boards/catalog.json', import.meta.url), 'utf8'));
const product = 'example_boards';
const accountId = '48101';
const planCode = 'studio_monthly';
const destination = 'https://boards.example.test/account';

async function localReceiver() {
  const key = randomUUID();
  const received: { event: ProductEventEnvelope; signed: boolean }[] = [];
  const receiver = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { body += chunk; });
    req.on('end', () => {
      const event = JSON.parse(body) as ProductEventEnvelope;
      const timestamp = String(req.headers['x-billing-event-timestamp']);
      const expected = createHmac('sha256', key).update(timestamp + '.' + body).digest('hex');
      received.push({
        event,
        signed: req.headers['x-billing-event-signature'] === 'sha256=' + expected &&
          req.headers['x-billing-event-id'] === event.eventId && Number.isFinite(Date.parse(timestamp))
      });
      // Simulate a transient receiver outage so the same event must survive a restart.
      res.writeHead(received.length === 1 ? 503 : 204).end();
    });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const address = receiver.address();
  assert(address && typeof address === 'object');
  const options: ProductEventOptions = {
    enabled: true,
    delivery: { batchSize: 1, maxAttempts: 3, retryBackoffMs: 1 },
    subscribers: [{
      key: 'boards', enabled: true, productCode: product, url: 'http://127.0.0.1:' + address.port,
      authMode: 'hmac', hmacSecret: key, eventTypes: ['subscription.activated']
    }]
  };
  return { received, options, receiver };
}

for (const client of ['sqlite', 'pg'] as const) {
  const suite = client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe;
  suite('Independent paid catalog on ' + client, function () {
    this.timeout(30000);
    it('honors configured plans through checkout, delivery retry, renewal, usage, refund and termination', async () => {
      const fixture = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      const db = fixture.first;
      const sandbox = sinon.createSandbox();
      let receiver: ReturnType<typeof createServer> | undefined;
      try {
        const local = await localReceiver();
        receiver = local.receiver;
        const { options, received } = local;
        const secret = randomUUID();
        sandbox.stub(configService, 'getOptionalString').callThrough().withArgs('stripe.webhookSecret').returns(secret);
        // Only the provider boundary is simulated. The SDK signs and verifies JSON locally.
        const stripe = new Stripe('offline-test');
        const adapter = new StripeProviderAdapter(stripe);
        const orders: Record<string, string>[] = [];
        const day = 86400;
        const now = Math.floor(Date.now() / 1000);
        const registry = {
          isEnabled: (name: string) => ['stripe', 'apple', 'paypal'].includes(name),
          getProvider: () => ({
            verifyWebhook: adapter.verifyWebhook.bind(adapter),
            findOrCreateCustomer: async () => 'cus_example',
            createCheckoutSession: async ({ metadata }: { metadata: Record<string, string> }) => {
              orders.push(metadata);
              return { provider: 'stripe', providerSessionId: 'cs_' + metadata.plan_code, checkoutUrl: 'https://example.invalid/checkout' };
            },
            finalizeCheckoutSession: async ({ providerSessionId }: { providerSessionId: string }) => {
              if (providerSessionId === 'cs_studio_monthly') {
                return { status: 'complete', subscription: {
                  providerSubscriptionId: 'sub_studio', status: 'active', metadata: orders[0],
                  currentPeriodStart: new Date((now - day) * 1000), currentPeriodEnd: new Date((now + 29 * day) * 1000)
                } };
              }
              assert.equal(providerSessionId, 'cs_studio_pack');
              return { status: 'complete', capture: {
                status: 'COMPLETED', providerPaymentIntentId: 'pi_example', providerChargeId: 'ch_example',
                amount: 250, currency: 'usd', raw: {}
              } };
            }
          })
        };
        const open = async (connection: typeof db) => {
          const container = createContainer();
          for (const [id, value] of [
            [TYPES.Knex, connection], [TYPES.BillingProviderRegistry, registry],
            [TYPES.ProductEventOptions, options], [TYPES.ReturnDestinations, { [product]: [destination] }]
          ] as const) {
            await container.unbind(id);
            container.bind(id).toConstantValue(value);
          }
          return {
            app: createApp(container),
            api: container.get<BillingApplicationService>(TYPES.BillingApplicationService),
            usage: container.get<UsageService>(TYPES.UsageService),
            events: container.get<ProductEventService>(TYPES.ProductEventService)
          };
        };
        let runtime = await open(db);
        const admin = configService.getString('admin.devToken');
        const create = (path: string, input: object) => request(runtime.app).post('/admin/' + path)
          .set('x-billing-admin', admin).send(input).expect(201);
        assert.equal(catalog.productCode, product);
        await create('products', { productCode: product, name: catalog.name });
        for (const { entitlements, ...plan } of catalog.plans) {
          const path = 'products/' + product + '/plans';
          await create(path, plan);
          await request(runtime.app).put('/admin/' + path + '/' + plan.planCode + '/entitlements')
            .set('x-billing-admin', admin).send({ entitlements }).expect(200);
        }
        const studio = async () => (await runtime.api.listPlans(product)).plans.find(p => p.planCode === planCode);
        const start = (code: string, url = destination) => runtime.api.createCheckoutSession(product, {
          accountId, accountType: 'user', planCode: code, idempotencyKey: 'order_' + code,
          successUrl: url + '?checkout=success', cancelUrl: url + '?checkout=cancel'
        });
        assert.equal((await studio())?.checkoutAvailable, false);
        await create('provider-mappings', {
          productCode: product, planCode, provider: 'paypal', providerPriceId: 'example_studio_paypal', unitAmount: 725
        });
        const alternateOnly = await studio();
        assert.equal(alternateOnly?.checkoutAvailable, false);
        assert.equal(alternateOnly?.checkoutProvider, null);
        assert.equal(alternateOnly?.unitAmount, null);
        await assert.rejects(start(planCode), /No active provider price mapping/);
        assert.equal(orders.length, 0);
        await create('provider-mappings', {
          productCode: product, planCode, provider: 'apple', providerPriceId: 'example.studio.monthly', unitAmount: 950
        });
        assert.equal((await studio())?.unitAmount, 950);
        assert.equal((await studio())?.checkoutAvailable, false);
        assert.equal((await studio())?.checkoutProvider, null);
        for (const [code, amount] of [[planCode, 800], ['studio_pack', 250]] as const) {
          await create('provider-mappings', {
            productCode: product, planCode: code, provider: 'stripe', providerPriceId: 'price_' + code, unitAmount: amount
          });
        }
        assert.equal((await studio())?.unitAmount, 800);
        assert.equal((await studio())?.checkoutAvailable, true);
        assert.equal((await studio())?.checkoutProvider, 'stripe');
        const current = () => runtime.api.getEntitlements(product, accountId);
        assert.equal((await current()).features.max_workspaces, 3);
        await assert.rejects(start(planCode, 'https://notes.example.test/account'), { code: 'billing_return_url_invalid' });
        await start(planCode);
        await start(planCode);
        assert.equal(orders.length, 1);
        assert.equal(orders[0]?.product_code, product);
        assert.equal(orders[0]?.plan_code, planCode);
        assert.equal(orders[0]?.provider, 'stripe');
        assert.equal((await current()).planCode, 'free');
        const send = (id: string, type: string, object: object) => {
          const payload = JSON.stringify({ id, type, data: { object } });
          const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
          return request(runtime.app).post('/stripe/webhook').type('json').set('stripe-signature', signature).send(payload).expect(200);
        };
        const subscription = (from: number, to: number, status = 'active') => ({
          id: 'sub_studio', status, metadata: orders[0],
          items: { data: [{ current_period_start: now + from * day, current_period_end: now + to * day }] }
        });
        await send('evt_first', 'customer.subscription.created', subscription(-30, -1));
        assert.equal((await current()).planCode, 'free');
        const renewal = subscription(-1, 29);
        await send('evt_renew', 'customer.subscription.updated', renewal);
        await send('evt_checkout', 'checkout.session.completed', { id: 'cs_studio_monthly', metadata: orders[0] });
        const completed = await db('billing_checkout_sessions').where({ provider_session_id: 'cs_studio_monthly' }).first();
        assert.equal(completed.status, 'completed');
        const paid = await current();
        assert.equal(paid.planCode, planCode);
        assert.deepEqual(paid.features, (await studio())?.entitlements);
        assert.equal(paid.features.max_tasks, null);
        assert.equal(paid.features['attachments.enabled'], true);
        assert.equal(paid.features['integrations.microsoft_todo'], true);
        assert.equal(paid.features['usage.ai_credits.monthly'], 17);
        assert.equal(paid.features['attachments.storage_bytes'], 536870912);
        assert.equal(await runtime.events.deliverDue('first'), 0);
        assert.equal(received.length, 1);
        runtime = await open(fixture.second);
        assert.equal((await send('evt_renew', 'customer.subscription.updated', renewal)).body.duplicate, true);
        await wait(options.delivery.retryBackoffMs);
        assert.equal(await runtime.events.deliverDue('second'), 1);
        assert.equal(await runtime.events.deliverDue('no-duplicate'), 0);
        assert.equal(received.length, 2);
        assert.deepEqual(received[0]?.event, received[1]?.event);
        assert(received.every(r => r.signed && r.event.productCode === product && r.event.accountId === accountId &&
          r.event.eventType === 'subscription.activated' && r.event.payload.planCode === planCode));
        const quote = (quantity: number) => runtime.usage.quote(product, { accountId, featureKey: 'ai.chat', quantity });
        assert.equal((await quote(17)).allowed, true);
        assert.equal((await quote(18)).allowed, false);
        const use = { accountId, featureKey: 'ai.chat', idempotencyKey: 'usage_a' };
        await assert.rejects(runtime.usage.reserve(product, { ...use, quantity: 18 }), { code: 'usage_credits_insufficient' });
        const hold = await runtime.usage.reserve(product, { ...use, quantity: 4 });
        await runtime.usage.commit({ productCode: product, reservationId: hold.reservationId, actualQuantity: 4 });
        assert.equal((await quote(1)).availableQuantity, 13);
        await start('studio_pack');
        const purchase = { id: 'cs_studio_pack', metadata: orders[1] };
        await send('evt_pack', 'checkout.session.completed', purchase);
        assert.equal((await quote(1)).availableQuantity, 19);
        const refund = { id: 're_sample', payment_intent: 'pi_example', charge: 'ch_example', status: 'succeeded', amount: 250, currency: 'usd' };
        await send('evt_refund', 'refund.created', refund);
        await send('evt_again', 'refund.updated', refund);
        await send('evt_replay', 'checkout.session.completed', purchase);
        assert.equal((await quote(1)).availableQuantity, 13);
        assert.equal((await current()).planCode, planCode);
        assert.equal((await db('billing_purchases').first()).status, 'refunded');
        await send('evt_deleted', 'customer.subscription.deleted', subscription(-1, 29, 'canceled'));
        await send('evt_old', 'customer.subscription.updated', renewal);
        assert.equal((await current()).planCode, 'free');
        assert.equal((await current()).features.max_workspaces, 3);
        assert.equal((await db('billing_credit_grants')).length, 3);
      } finally {
        receiver?.close();
        sandbox.restore();
        await fixture.cleanup();
      }
    });
  });
}
