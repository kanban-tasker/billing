import { expect } from 'chai';
import sinon from 'sinon';
import { BillingActivityRepositoryImpl } from '../../../../../../src/modules/billing-activity/infrastructure/persistence/BillingActivityRepositoryImpl.js';
import { BillingActivityDao } from '../../../../../../src/modules/billing-activity/infrastructure/persistence/BillingActivityDao.js';

const now = new Date('2026-05-14T12:00:00.000Z');

describe('BillingActivityRepositoryImpl', () => {
  describe('record', () => {
    it('adds a stable dedupe key and maps the stored row', async () => {
      const dao = sinon.createStubInstance(BillingActivityDao);
      dao.record.resolves(row({ dedupe_key: 'paypal:webhook:payment.capture.completed:cap_123' }));
      const repository = new BillingActivityRepositoryImpl(dao as any);

      const result = await repository.record({
        provider: 'paypal',
        activityType: 'webhook',
        eventType: 'PAYMENT.CAPTURE.COMPLETED',
        providerResourceId: 'CAP_123',
        title: 'Capture completed'
      });

      expect(result.dedupeKey).to.equal('paypal:webhook:payment.capture.completed:cap_123');
      expect(result.provider).to.equal('paypal');
      expect(dao.record.firstCall.args[0].dedupeKey).to.equal('paypal:webhook:payment.capture.completed:cap_123');
    });
  });

  describe('list', () => {
    it('maps activity rows returned by the DAO', async () => {
      const dao = sinon.createStubInstance(BillingActivityDao);
      dao.list.resolves([row({ id: 2, title: 'Subscription active', activity_type: 'subscription' })]);
      const repository = new BillingActivityRepositoryImpl(dao as any);

      const result = await repository.list({ externalAccountId: 'user-1' });

      expect(result).to.have.length(1);
      expect(result[0]!.id).to.equal(2);
      expect(result[0]!.title).to.equal('Subscription active');
      expect(dao.list.calledOnceWith({ externalAccountId: 'user-1' })).to.equal(true);
    });
  });
});

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    dedupe_key: 'key',
    product_code: 'example_notes',
    billing_account_id: 10,
    external_account_id: 'user-1',
    plan_code: 'pro_monthly',
    provider: 'paypal',
    activity_type: 'webhook',
    event_type: 'PAYMENT.CAPTURE.COMPLETED',
    title: 'Capture completed',
    summary: 'Capture completed.',
    status: 'processed',
    severity: 'info',
    amount: null,
    currency: 'usd',
    provider_resource_id: 'CAP_123',
    related_resource_type: 'provider_event',
    related_resource_id: '7',
    provider_dashboard_url: null,
    occurred_at: now,
    metadata_json: '{}',
    created_at: now,
    updated_at: now,
    ...overrides
  };
}
