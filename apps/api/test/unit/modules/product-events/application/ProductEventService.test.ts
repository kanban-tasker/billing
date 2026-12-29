import { expect } from 'chai';
import sinon from 'sinon';
import { ProductEventService } from '../../../../../src/modules/product-events/application/ProductEventService.js';
import type { ProductEventDelivery } from '../../../../../src/modules/product-events/domain/ProductEventTypes.js';
import type { ProductEventOptions } from '../../../../../src/modules/product-events/domain/ProductEventOptions.js';
import type { ProductEventDeliveryClient } from '../../../../../src/modules/product-events/domain/ProductEventDeliveryClient.js';

describe('ProductEventService', () => {
  describe('deliverDue', () => {
    it('persists retry timing without depending on a wakeup job', async () => {
      const nextAttemptFloor = Date.now() + 55_000;
      const delivery = productEventDelivery({ attempts: 1, maxAttempts: 3 });
      const dao = {
        claimDueDeliveries: sinon.stub().onFirstCall().resolves([delivery]).onSecondCall().resolves([]),
        markDelivered: sinon.stub().resolves(true),
        renew: sinon.stub().resolves(true),
        markFailed: sinon.stub().resolves(true)
      };
      const jobs = { enqueue: sinon.stub().resolves({}) };
      const logger = { debug: sinon.stub(), info: sinon.stub(), warn: sinon.stub() };
      const deliveryClient = { deliver: sinon.stub().rejects(new Error('temporarily unavailable')) };
      const service = createService(dao as any, jobs as any, logger as any, undefined, deliveryClient as any);

      const delivered = await service.deliverDue('worker-1');

      expect(delivered).to.equal(0);
      expect(dao.markFailed.calledOnce).to.equal(true);
      expect(jobs.enqueue.notCalled).to.equal(true);
      expect(dao.claimDueDeliveries.alwaysCalledWith('worker-1', 1)).to.equal(true);
      expect(dao.markFailed.firstCall.args[0]).to.equal(delivery);
      expect(dao.markFailed.firstCall.args[2].getTime()).to.be.greaterThanOrEqual(nextAttemptFloor);
    });
  });
});

function createService(
  dao: any,
  jobs: any = {},
  logger: any = {},
  options: ProductEventOptions = testOptions(),
  deliveryClient: ProductEventDeliveryClient = { deliver: async () => undefined }
): ProductEventService {
  return new ProductEventService(dao, jobs, logger, options, deliveryClient);
}

function testOptions(): ProductEventOptions {
  return {
    enabled: true,
    delivery: {
      batchSize: 10,
      maxAttempts: 8,
      retryBackoffMs: 60_000
    },
    subscribers: [{
      key: 'example_notes',
      enabled: true,
      productCode: 'example_notes',
      url: 'http://127.0.0.1/internal/billing/events',
      authMode: 'hmac',
      eventTypes: [],
      hmacSecret: 'local-secret'
    }]
  };
}

function productEventDelivery(overrides: Partial<ProductEventDelivery> = {}): ProductEventDelivery {
  const now = new Date();
  return {
    claim: { token: 'test', owner: 'worker-1', expiresAt: new Date(Date.now() + 120_000) },
    id: 7,
    productEventId: 11,
    subscriberKey: 'example_notes',
    subscriberUrl: 'http://127.0.0.1/internal/billing/events',
    authMode: 'hmac',
    status: 'processing',
    attempts: 1,
    maxAttempts: 3,
    nextAttemptAt: now,
    event: {
      id: 11,
      eventId: 'evt_product_1',
      schemaVersion: 1,
      productCode: 'example_notes',
      billingAccountId: 42,
      externalAccountId: '42',
      eventType: 'ai_credits.granted',
      idempotencyKey: 'ai_credits.granted:stripe:cs_test_1',
      occurredAt: now,
      sourceProvider: 'stripe',
      sourceResourceType: 'checkout_session',
      sourceResourceId: 'cs_test_1',
      payload: {
        planCode: 'ai_credits_500',
        creditsGranted: 500
      }
    },
    ...overrides
  };
}
