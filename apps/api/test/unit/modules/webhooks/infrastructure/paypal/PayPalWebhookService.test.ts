import { eventProcessorFixture } from '../../../../helpers/provider-event-processor.js';
import { expect } from 'chai';
import sinon from 'sinon';
import { PayPalWebhookService } from '../../../../../../src/modules/webhooks/infrastructure/paypal/PayPalWebhookService.js';

describe('PayPalWebhookService', () => {
  const paypalHeaders = {
    'paypal-transmission-id': 't',
    'paypal-transmission-time': 'now',
    'paypal-cert-url': 'https://paypal.test/cert',
    'paypal-auth-algo': 'SHA256withRSA',
    'paypal-transmission-sig': 'sig'
  };

  function createSubject(overrides: Partial<Record<string, any>> = {}) {
    const eventRow = {
      id: 55,
      provider: 'paypal',
      provider_event_id: 'WH-1',
      event_type: 'PAYMENT.CAPTURE.COMPLETED',
      payload_json: { id: 'WH-1', event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: {} }
    };
    const provider = {
      verifyWebhook: sinon.stub().resolves({
        provider: 'paypal',
        providerEventId: 'WH-1',
        eventType: 'PAYMENT.CAPTURE.COMPLETED',
        payload: eventRow.payload_json
      })
    };
    const events = {
      find: sinon.stub().resolves(null),
      create: sinon.stub().resolves(55),
      findById: sinon.stub().resolves(eventRow),
      markProcessing: sinon.stub().resolves(),
      markProcessed: sinon.stub().resolves(),
      markFailed: sinon.stub().resolves(),
      recordAttempt: sinon.stub().resolves(),
      listFailed: sinon.stub().resolves([eventRow])
    };
    const checkoutSessions = { findByProviderSession: sinon.stub().resolves(null) };
    const metrics = { recordWebhookEvent: sinon.stub() };
    const providers = { getProvider: sinon.stub().returns(provider) };
    const usage = { grantPurchaseCredits: sinon.stub().resolves(), grantSubscriptionCredits: sinon.stub().resolves() };
    const service = new PayPalWebhookService(
      overrides.billing ?? {},
      overrides.events ?? events,
      overrides.checkoutSessions ?? checkoutSessions,
      overrides.purchases ?? {},
      overrides.providers ?? providers,
      overrides.timeline ?? {},
      overrides.metrics ?? metrics
    , eventProcessorFixture(overrides.events ?? events));
    return { service, events, provider, metrics, usage };
  }

  describe('handle', () => {
    it('verifies, persists, and processes new PayPal events idempotently', async () => {
      const subject = createSubject();

      const result = await subject.service.handle(Buffer.from(JSON.stringify({ id: 'WH-1' })), paypalHeaders);

      expect(result).to.deep.equal({ received: true });
      expect(subject.provider.verifyWebhook.calledOnce).to.equal(true);
      expect(subject.events.create.calledWithMatch({ provider: 'paypal', providerEventId: 'WH-1' })).to.equal(true);
      expect(subject.events.markProcessed.calledWith(55)).to.equal(true);
    });

    it('does not persist duplicate PayPal provider events', async () => {
      const subject = createSubject();
      subject.events.find.resolves({ id: 55, processing_status: 'processed' });

      const result = await subject.service.handle(Buffer.from(JSON.stringify({ id: 'WH-1' })), paypalHeaders);

      expect(result).to.deep.equal({ received: true, duplicate: true });
      expect(subject.events.create.called).to.equal(false);
      expect(subject.metrics.recordWebhookEvent.calledWithMatch({ status: 'duplicate' })).to.equal(true);
    });

    for (const status of ['received', 'processing', 'failed']) {
      it(`does not classify a ${status} event recovery as a completed duplicate`, async () => {
        const subject = createSubject();
        subject.events.find.resolves({ id: 55, processing_status: status });
        expect(await subject.service.handle(Buffer.from('{}'), paypalHeaders)).to.deep.equal({ received: true });
        expect(subject.events.markProcessed.calledOnce).to.equal(true);
        expect(subject.metrics.recordWebhookEvent.calledWithMatch({ status: 'duplicate' })).to.equal(false);
      });
    }
  });

  describe('reprocessFailed', () => {
    it('reprocesses only failed PayPal provider events', async () => {
      const subject = createSubject();
      subject.events.listFailed.resolves([
        {
          id: 55,
          provider: 'paypal',
          payload_json: { id: 'WH-1', event_type: 'UNKNOWN', resource: {} }
        },
        {
          id: 56,
          provider: 'stripe',
          payload_json: { id: 'evt_1', type: 'checkout.session.completed' }
        }
      ]);

      const count = await subject.service.reprocessFailed();

      expect(count).to.equal(1);
      expect(subject.events.findById.calledWith(55)).to.equal(true);
      expect(subject.events.findById.calledWith(56)).to.equal(false);
    });
  });

  describe('reprocess', () => {
    it('delegates capture replay to guarded finalization without independent grant or checkout writes', async () => {
      const eventRow = {
        id: 57,
        provider: 'paypal',
        provider_event_id: 'WH-capture',
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        payload_json: {
          id: 'WH-capture',
          event_type: 'PAYMENT.CAPTURE.COMPLETED',
          resource: {
            id: 'CAPTURE-1',
            status: 'COMPLETED',
            amount: { currency_code: 'USD', value: '5.00' },
            supplementary_data: { related_ids: { order_id: 'ORDER-1' } }
          }
        }
      };
      const events = {
        findById: sinon.stub().resolves(eventRow),
        markProcessing: sinon.stub().resolves(),
        markProcessed: sinon.stub().resolves(),
        markFailed: sinon.stub().resolves(),
        recordAttempt: sinon.stub().resolves()
      };
      const checkoutSessions = {
        findByProviderSession: sinon.stub().resolves({
          id: 30,
          billing_account_id: 10,
          product_code: 'example_notes',
          plan_code: 'premium_themes_pack',
          provider_session_id: 'ORDER-1',
          status: 'completed',
          price_variant_code: 'default',
          currency: 'usd'
        }),
        markCompleted: sinon.stub().resolves({ id: 30, status: 'completed' })
      };
      const purchases = {
        findByProviderSession: sinon.stub().resolves({ id: 20, status: 'completed' }),
        upsertCompleted: sinon.stub().resolves({ id: 20, status: 'completed' })
      };
      const timeline = { append: sinon.stub().resolves({}) };
      const billing = { finalizeCheckoutSession: sinon.stub().resolves({ fulfilled: false, status: 'refunded' }) };
      const subject = createSubject({
        billing,
        events,
        checkoutSessions,
        purchases,
        entitlements: { list: sinon.stub().resolves([]) },
        grants: { replaceForPurchase: sinon.stub().resolves([]) },
        timeline
      });

      await subject.service.reprocess(57, 'test');

      expect(billing.finalizeCheckoutSession.calledOnceWithExactly('example_notes', { provider: 'paypal', providerSessionId: 'ORDER-1' })).to.equal(true);
      expect(purchases.upsertCompleted.called).to.equal(false);
      expect(checkoutSessions.markCompleted.called).to.equal(false);
      expect(timeline.append.called).to.equal(false);
    });

    it('does not append duplicate subscription activation timeline rows when checkout is already completed', async () => {
      const eventRow = {
        id: 58,
        provider: 'paypal',
        provider_event_id: 'WH-sub-active',
        event_type: 'BILLING.SUBSCRIPTION.ACTIVATED',
        payload_json: {
          id: 'WH-sub-active',
          event_type: 'BILLING.SUBSCRIPTION.ACTIVATED',
          resource: { id: 'SUB-1', status: 'ACTIVE' }
        }
      };
      const events = {
        findById: sinon.stub().resolves(eventRow),
        markProcessing: sinon.stub().resolves(),
        markProcessed: sinon.stub().resolves(),
        markFailed: sinon.stub().resolves(),
        recordAttempt: sinon.stub().resolves()
      };
      const checkoutSessions = {
        findByProviderSession: sinon.stub().resolves({
          id: 31,
          billing_account_id: 10,
          product_code: 'example_notes',
          plan_code: 'pro_monthly',
          provider_session_id: 'SUB-1',
          status: 'completed'
        }),
        markCompleted: sinon.stub().resolves({ id: 31, status: 'completed' })
      };
      const billing = { upsertSubscriptionFromProvider: sinon.stub().resolves({}) };
      const timeline = { append: sinon.stub().resolves({}) };
      const subject = createSubject({ events, checkoutSessions, billing, timeline });

      await subject.service.reprocess(58, 'test');

      expect(billing.upsertSubscriptionFromProvider.calledOnce).to.equal(true);
      expect(checkoutSessions.markCompleted.calledWith(31)).to.equal(true);
      expect(timeline.append.called).to.equal(false);
    });

    it('marks fresh PayPal subscription approvals completed and writes one timeline row', async () => {
      const eventRow = {
        id: 59,
        provider: 'paypal',
        provider_event_id: 'WH-sub-fresh',
        event_type: 'BILLING.SUBSCRIPTION.ACTIVATED',
        payload_json: {
          id: 'WH-sub-fresh',
          event_type: 'BILLING.SUBSCRIPTION.ACTIVATED',
          resource: { id: 'SUB-2', status: 'ACTIVE' }
        }
      };
      const events = {
        findById: sinon.stub().resolves(eventRow),
        markProcessing: sinon.stub().resolves(),
        markProcessed: sinon.stub().resolves(),
        markFailed: sinon.stub().resolves(),
        recordAttempt: sinon.stub().resolves()
      };
      const checkoutSessions = {
        findByProviderSession: sinon.stub().resolves({
          id: 32,
          billing_account_id: 10,
          product_code: 'example_notes',
          plan_code: 'pro_monthly',
          provider_session_id: 'SUB-2',
          status: 'created'
        }),
        markCompleted: sinon.stub().resolves({ id: 32, status: 'completed' })
      };
      const billing = { upsertSubscriptionFromProvider: sinon.stub().resolves({}) };
      const timeline = { append: sinon.stub().resolves({}) };
      const subject = createSubject({ events, checkoutSessions, billing, timeline });

      await subject.service.reprocess(59, 'test');

      expect(billing.upsertSubscriptionFromProvider.calledWithMatch({
        currentPeriodKey: 'event:WH-sub-fresh'
      })).to.equal(true);
      expect(checkoutSessions.markCompleted.calledWith(32)).to.equal(true);
      expect(timeline.append.calledOnce).to.equal(true);
    });

    it('passes PayPal subscription period dates when webhook payload includes billing info', async () => {
      const eventRow = {
        id: 60,
        provider: 'paypal',
        provider_event_id: 'WH-sub-renewed',
        event_type: 'BILLING.SUBSCRIPTION.RENEWED',
        payload_json: {
          id: 'WH-sub-renewed',
          event_type: 'BILLING.SUBSCRIPTION.RENEWED',
          resource: {
            id: 'SUB-3',
            status: 'ACTIVE',
            billing_info: {
              last_payment: { time: '2026-05-16T04:00:00Z' },
              next_billing_time: '2026-06-16T04:00:00Z'
            }
          }
        }
      };
      const events = {
        findById: sinon.stub().resolves(eventRow),
        markProcessing: sinon.stub().resolves(),
        markProcessed: sinon.stub().resolves(),
        markFailed: sinon.stub().resolves(),
        recordAttempt: sinon.stub().resolves()
      };
      const checkoutSessions = {
        findByProviderSession: sinon.stub().resolves({
          id: 33,
          billing_account_id: 10,
          product_code: 'example_notes',
          plan_code: 'pro_monthly',
          provider_session_id: 'SUB-3',
          status: 'completed'
        }),
        markCompleted: sinon.stub().resolves({ id: 33, status: 'completed' })
      };
      const billing = { upsertSubscriptionFromProvider: sinon.stub().resolves({}) };
      const subject = createSubject({ events, checkoutSessions, billing, timeline: { append: sinon.stub().resolves({}) } });

      await subject.service.reprocess(60, 'test');

      const input = billing.upsertSubscriptionFromProvider.firstCall.args[0];
      expect(input.currentPeriodKey).to.equal(null);
      expect(input.currentPeriodStart.toISOString()).to.equal('2026-05-16T04:00:00.000Z');
      expect(input.currentPeriodEnd.toISOString()).to.equal('2026-06-16T04:00:00.000Z');
    });
  });
});
