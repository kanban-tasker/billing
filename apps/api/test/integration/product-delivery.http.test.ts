import { createHmac } from 'node:crypto';
import type { LoggerService } from '../../src/logging/LoggerService.js';
import type { JobQueue } from '../../src/modules/jobs/domain/JobQueue.js';
import { ProductEventService } from '../../src/modules/product-events/application/ProductEventService.js';
import { ProductEventDao } from '../../src/modules/product-events/infrastructure/persistence/ProductEventDao.js';
import { ProductEventRepositoryImpl } from '../../src/modules/product-events/infrastructure/persistence/ProductEventRepositoryImpl.js';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { createServer, type Server, type RequestListener } from 'node:http';
import { expect } from 'chai';
import sinon from 'sinon';
import { ProductEventHttpDeliveryClient, EntraAccessTokenProvider } from '../../src/modules/product-events/infrastructure/delivery/ProductEventHttpDeliveryClient.js';
import type { ProductEventDelivery, ProductEventEnvelope, ProductEventSubscriber } from '../../src/modules/product-events/domain/ProductEventTypes.js';

describe('Product delivery real HTTP', function () {
  this.timeout(35_000);
  let server: Server;
  const envelope: ProductEventEnvelope = { eventId: 'stable-event', schemaVersion: 1, productCode: 'test', accountId: '1',
    eventType: 'ai_credits.granted', idempotencyKey: 'stable-key', occurredAt: new Date().toISOString(),
    source: { provider: 'stripe', resourceType: 'purchase', resourceId: 'test' }, payload: {} };
  afterEach(async () => { sinon.restore(); server?.closeAllConnections(); if (server) await new Promise<void>(resolve => server.close(() => resolve())); });
  async function setup(listener: RequestListener, authMode: 'hmac' | 'entra' = 'hmac') {
    server = createServer(listener);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Receiver address unavailable.');
    const url = `http://127.0.0.1:${address.port}/events`;
    const subscriber: ProductEventSubscriber = { key: 'test', enabled: true, productCode: 'test', url, authMode, eventTypes: [], hmacSecret: 'synthetic-test', entraScope: 'test/.default' };
    const delivery: ProductEventDelivery = { id: 1, productEventId: 1, subscriberKey: 'test', subscriberUrl: url, authMode,
      status: 'processing', attempts: 1, maxAttempts: 5, nextAttemptAt: new Date(),
      claim: { token: 'fixture', owner: 'fixture', expiresAt: new Date(Date.now() + 120_000) },
      event: { id: 1, eventId: envelope.eventId, schemaVersion: 1, productCode: 'test', billingAccountId: 1, externalAccountId: '1',
        eventType: envelope.eventType, idempotencyKey: envelope.idempotencyKey, occurredAt: new Date(), sourceProvider: 'stripe', sourceResourceType: 'purchase', sourceResourceId: 'test', payload: {} } };
    return { subscriber, delivery, client: new ProductEventHttpDeliveryClient() };
  }
  for (const database of ['sqlite', 'pg'] as const) {
    const run = database === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? it.skip : it;
    run(`revalidates queued recipients and accepts an authorized key rotation (${database})`, async () => {
      const received: string[] = [];
      const { client, subscriber } = await setup((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          const timestamp = req.headers['x-billing-event-timestamp'];
          const signature = createHmac('sha256', 'rotated').update(`${timestamp}.${body}`).digest('hex');
          received.push(req.headers['x-billing-event-signature'] === 'sha256=' + signature ? 'rotated' : 'unexpected');
          res.statusCode = 204;
          res.end();
        });
      });
      const { first: db, cleanup } = await disposableDatabase(database, process.env.INTEGRITY_DATABASE_URL);
      try {
        await db('billing_products').insert(['test', 'other'].map(product => ({
          product_code: product, name: product, default_provider: 'stripe'
        })));
        await db('billing_accounts').insert({
          id: 1, product_code: 'test', external_account_id: 'shared', external_account_type: 'user'
        });
        const dao = new ProductEventDao(db);
        const repository = new ProductEventRepositoryImpl(dao);
        const input = { productCode: 'test', billingAccountId: 1, eventType: envelope.eventType,
          idempotencyKey: 'first', source: envelope.source, payload: {} };
        const [crossed] = await Promise.allSettled([
          dao.insertEventWithDeliveries({ ...input, productCode: 'other' }, [{ ...subscriber, productCode: 'other' }], 2)
        ]);
        expect(crossed?.status).to.equal('rejected');
        const send = (subscribers: ProductEventSubscriber[], enabled = true) => new ProductEventService(
          repository, {} as JobQueue, { warn: sinon.stub() } as unknown as LoggerService,
          { enabled, subscribers, delivery: { batchSize: 1, maxAttempts: 2, retryBackoffMs: 60_000 } }, client
        ).deliverDue('worker');
        const queue = async (idempotencyKey: string, attempts: number) => {
          const stored = await dao.insertEventWithDeliveries({ ...input, idempotencyKey }, [subscriber], attempts);
          const row = () => db('billing_product_event_deliveries').where({ product_event_id: stored.event.id });
          await row().update({ next_attempt_at: new Date(0) });
          return row;
        };

        const pending = await queue('first', 2);
        expect(await send([subscriber], false)).to.equal(0);
        expect((await pending().first()).attempts).to.equal(0);
        expect(await send([{ ...subscriber, enabled: false }])).to.equal(0);
        expect(await pending().first()).to.include({ status: 'queued', attempts: 1 });
        const restored = { ...subscriber, hmacSecret: 'rotated' };
        expect(await send([restored])).to.equal(0); // Still inside the persisted backoff.
        await pending().update({ next_attempt_at: new Date(0) });
        expect(await send([restored])).to.equal(1);
        expect(await pending().first()).to.include({ status: 'delivered', attempts: 2 });

        const mismatches: Partial<ProductEventSubscriber>[] = [
          { key: 'other' }, { productCode: 'other' }, { url: subscriber.url + '/new' },
          { authMode: 'entra' }, { eventTypes: ['subscription.activated'] }, { enabled: false }
        ];
        for (const [index, change] of mismatches.entries()) {
          const stale = await queue('stale-' + index, 1);
          expect(await send([{ ...subscriber, ...change }])).to.equal(0);
          expect(await stale().first()).to.include({ status: 'failed', attempts: 1 });
        }
        expect(await send([subscriber])).to.equal(0);
        expect(received).to.deep.equal(['rotated']);
      } finally {
        await cleanup();
      }
    });
  }

  it('reuses the event identity when a receiver accepts but loses its response', async () => {
    const received = new Set<string>(); let requests = 0;
    const { client, subscriber, delivery } = await setup((req, res) => {
      received.add(String(req.headers['x-billing-event-id'])); requests++;
      req.resume(); req.on('end', () => { if (requests === 1) req.socket.destroy(); else { res.statusCode = 204; res.end(); } });
    });
    expect((await Promise.allSettled([client.deliver(delivery, envelope, subscriber)]))[0]?.status).to.equal('rejected');
    await client.deliver(delivery, envelope, subscriber);
    expect(requests).to.equal(2); expect(received.size).to.equal(1);
  });
  it('bounds subscriber response size and keeps response content out of errors', async () => {
    const { client, subscriber, delivery } = await setup((_req, res) => { res.statusCode = 200; res.end('sensitive-response-'.repeat(5000)); });
    const [result] = await Promise.allSettled([client.deliver(delivery, envelope, subscriber)]);
    expect(result?.status).to.equal('rejected');
    if (result?.status === 'rejected') {
      expect(String(result.reason)).not.to.contain('sensitive-response');
      expect(String(result.reason)).to.contain('size limit');
    }
  });
  it('aborts an in-flight HTTP request when processing ownership is lost', async () => {
    const { client, subscriber, delivery } = await setup(req => req.resume());
    const controller = new AbortController(); const started = Date.now();
    const operation = client.deliver(delivery, envelope, subscriber, controller.signal);
    const timer = setTimeout(() => controller.abort(), 30);
    const [result] = await Promise.allSettled([operation]); clearTimeout(timer);
    expect(result?.status).to.equal('rejected'); expect(Date.now() - started).to.be.lessThan(2000);
  });
  it('applies the real thirty-second deadline to authentication before HTTP', async () => {
    let requests = 0;
    const { client, subscriber, delivery } = await setup((_req, res) => { requests++; res.end(); }, 'entra');
    sinon.stub(EntraAccessTokenProvider.prototype, 'getToken').returns(new Promise(() => {}));
    const started = Date.now();
    const [result] = await Promise.allSettled([client.deliver(delivery, envelope, subscriber)]);
    expect(result?.status).to.equal('rejected'); expect(requests).to.equal(0);
    expect(Date.now() - started).to.be.within(29_000, 33_000);
  });
});
