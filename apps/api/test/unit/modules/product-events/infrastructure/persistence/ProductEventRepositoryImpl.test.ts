import { expect } from 'chai';
import sinon from 'sinon';
import { ProductEventRepositoryImpl } from '../../../../../../src/modules/product-events/infrastructure/persistence/ProductEventRepositoryImpl.js';

describe('ProductEventRepositoryImpl', () => {
  describe('admin reads', () => {
    it('maps product events with delivery summaries without exposing subscriber auth data', async () => {
      const occurredAt = new Date('2026-07-03T12:00:00.000Z');
      const dao = {
        listEvents: sinon.stub().resolves([{
          id: 11,
          event_id: 'evt_product_1',
          schema_version: 1,
          product_code: 'example_notes',
          billing_account_id: 42,
          external_account_id: '42',
          event_type: 'ai_credits.granted',
          idempotency_key: 'ai_credits.granted:stripe:cs_test_1',
          occurred_at: occurredAt,
          source_provider: 'stripe',
          source_resource_type: 'checkout_session',
          source_resource_id: 'cs_test_1',
          payload_json: JSON.stringify({ creditsGranted: 500 }),
          created_at: occurredAt,
          updated_at: occurredAt,
          delivery_total: 2,
          queued_count: 1,
          processing_count: 0,
          delivered_count: 1,
          failed_count: 0
        }])
      };
      const service = new ProductEventRepositoryImpl(dao as any);

      const events = await service.listEvents({ productCode: 'example_notes' });

      expect(dao.listEvents.calledOnceWithExactly({ productCode: 'example_notes' })).to.equal(true);
      expect(events).to.deep.equal([{
        id: 11,
        eventId: 'evt_product_1',
        schemaVersion: 1,
        productCode: 'example_notes',
        billingAccountId: 42,
        externalAccountId: '42',
        eventType: 'ai_credits.granted',
        idempotencyKey: 'ai_credits.granted:stripe:cs_test_1',
        occurredAt: '2026-07-03T12:00:00.000Z',
        sourceProvider: 'stripe',
        sourceResourceType: 'checkout_session',
        sourceResourceId: 'cs_test_1',
        payload: { creditsGranted: 500 },
        createdAt: '2026-07-03T12:00:00.000Z',
        updatedAt: '2026-07-03T12:00:00.000Z',
        deliverySummary: {
          total: 2,
          queued: 1,
          processing: 0,
          delivered: 1,
          failed: 0
        }
      }]);
      expect(JSON.stringify(events)).not.to.contain('hmac');
      expect(JSON.stringify(events)).not.to.contain('secret');
    });

    it('maps product event deliveries with parent event context', async () => {
      const occurredAt = new Date('2026-07-03T12:00:00.000Z');
      const updatedAt = new Date('2026-07-03T12:01:00.000Z');
      const dao = {
        listDeliveries: sinon.stub().resolves([{
          id: 101,
          product_event_id: 11,
          subscriber_key: 'example_notes',
          subscriber_url: 'http://localhost:5002/internal/billing/events',
          auth_mode: 'hmac',
          status: 'failed',
          attempts: 8,
          max_attempts: 8,
          next_attempt_at: updatedAt,
          locked_at: null,
          locked_by: null,
          delivered_at: null,
          last_error: 'Subscriber returned 500',
          created_at: occurredAt,
          updated_at: updatedAt,
          event_id: 'evt_product_1',
          schema_version: 1,
          product_code: 'example_notes',
          billing_account_id: 42,
          external_account_id: '42',
          event_type: 'ai_credits.granted',
          occurred_at: occurredAt,
          source_provider: 'stripe',
          source_resource_type: 'checkout_session',
          source_resource_id: 'cs_test_1',
          payload_json: JSON.stringify({ creditsGranted: 500 })
        }])
      };
      const service = new ProductEventRepositoryImpl(dao as any);

      const deliveries = await service.listDeliveries({ status: 'failed' });

      expect(dao.listDeliveries.calledOnceWithExactly({ status: 'failed' })).to.equal(true);
      expect(deliveries[0]).to.include({
        id: 101,
        productEventId: 11,
        eventId: 'evt_product_1',
        productCode: 'example_notes',
        externalAccountId: '42',
        eventType: 'ai_credits.granted',
        subscriberKey: 'example_notes',
        subscriberUrl: 'http://localhost:5002/internal/billing/events',
        authMode: 'hmac',
        status: 'failed',
        attempts: 8,
        maxAttempts: 8,
        lastError: 'Subscriber returned 500'
      });
      expect(deliveries[0]?.payload).to.deep.equal({ creditsGranted: 500 });
    });
  });

});
