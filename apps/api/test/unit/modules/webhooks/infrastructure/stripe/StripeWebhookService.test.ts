import { eventProcessorFixture } from '../../../../helpers/provider-event-processor.js';
import { expect } from 'chai';
import sinon from 'sinon';
import { StripeWebhookService } from '../../../../../../src/modules/webhooks/infrastructure/stripe/StripeWebhookService.js';

describe('StripeWebhookService', () => {
  function createSubject(payload: Record<string, unknown>) {
    const eventRow = {
      id: 44,
      provider: 'stripe',
      provider_event_id: payload.id,
      event_type: payload.type,
      payload_json: payload
    };
    const events = {
      findById: sinon.stub().resolves(eventRow),
      markProcessing: sinon.stub().resolves(),
      markProcessed: sinon.stub().resolves(),
      markFailed: sinon.stub().resolves(),
      recordAttempt: sinon.stub().resolves(),
      listFailed: sinon.stub().resolves([])
    };
    const billing = { upsertSubscriptionFromProvider: sinon.stub().resolves({ stale: false }) };
    const checkoutSessions = {
      findByProviderSession: sinon.stub().resolves(null),
      markExpired: sinon.stub().resolves({})
    };
    const timeline = { append: sinon.stub().resolves({}) };
    const productEvents = { publish: sinon.stub().resolves() };
    const metrics = { recordWebhookEvent: sinon.stub() };
    const service = new StripeWebhookService(
      billing as any,
      events as any,
      checkoutSessions as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      productEvents as any,
      timeline as any,
      metrics as any
    , eventProcessorFixture(events));
    return { service, billing, checkoutSessions, events, timeline };
  }

  function createWebhookSubject(payload: Record<string, unknown>, existing?: Record<string, unknown> | null) {
    const eventRow = {
      id: existing?.id ?? 55,
      provider: 'stripe',
      provider_event_id: payload.id,
      event_type: payload.type,
      payload_json: payload,
      processing_status: existing?.processing_status ?? 'received'
    };
    const events = {
      find: sinon.stub().resolves(existing ?? null),
      create: sinon.stub().resolves(eventRow.id),
      findById: sinon.stub().resolves(eventRow),
      markProcessing: sinon.stub().resolves(),
      markProcessed: sinon.stub().resolves(),
      markFailed: sinon.stub().resolves(),
      recordAttempt: sinon.stub().resolves(),
      listFailed: sinon.stub().resolves([])
    };
    const billing = { upsertSubscriptionFromProvider: sinon.stub().resolves({ stale: false }) };
    const checkoutSessions = {
      findByProviderSession: sinon.stub().resolves(null),
      markExpired: sinon.stub().resolves({})
    };
    const timeline = { append: sinon.stub().resolves({}) };
    const productEvents = { publish: sinon.stub().resolves() };
    const metrics = { recordWebhookEvent: sinon.stub() };
    const providers = {
      getProvider: sinon.stub().returns({
        verifyWebhook: sinon.stub().resolves({
          providerEventId: payload.id,
          eventType: payload.type,
          payload
        })
      })
    };
    const service = new StripeWebhookService(
      billing as any,
      events as any,
      checkoutSessions as any,
      {} as any,
      {} as any,
      {} as any,
      providers as any,
      {} as any,
      productEvents as any,
      timeline as any,
      metrics as any
    , eventProcessorFixture(events));
    return { service, billing, events, metrics };
  }

  it('reprocesses failed persisted events when Stripe retries delivery', async () => {
    const payload = {
      id: 'evt_retry',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_retry',
          status: 'active',
          current_period_start: 1780979782,
          current_period_end: 1783571782,
          metadata: {
            billing_account_id: '121',
            product_code: 'example_notes',
            plan_code: 'personal_monthly',
            account_id: '2'
          }
        }
      }
    };
    const subject = createWebhookSubject(payload, {
      id: 55,
      processing_status: 'failed'
    });

    const result = await subject.service.handle(Buffer.from('{}'), 'sig_test');

    expect(result).to.deep.equal({ received: true });
    expect(subject.events.create.called).to.equal(false);
    expect(subject.billing.upsertSubscriptionFromProvider.calledOnce).to.equal(true);
    expect(subject.events.markProcessed.calledOnceWith(55)).to.equal(true);
  });

  for (const status of ['received', 'processing', 'failed']) {
    it(`does not classify a ${status} event recovery as a completed duplicate`, async () => {
      const subject = createWebhookSubject({ id: 'evt_recover', type: 'unhandled.test', data: { object: {} } }, {
        id: 55, processing_status: status
      });
      expect(await subject.service.handle(Buffer.from('{}'), 'sig_test')).to.deep.equal({ received: true });
      expect(subject.events.markProcessed.calledOnce).to.equal(true);
      expect(subject.metrics.recordWebhookEvent.calledWithMatch({ status: 'duplicate' })).to.equal(false);
    });
  }

  it('classifies an already processed event as duplicate without reprocessing', async () => {
    const subject = createWebhookSubject({ id: 'evt_done', type: 'unhandled.test', data: { object: {} } }, {
      id: 55, processing_status: 'processed'
    });
    expect(await subject.service.handle(Buffer.from('{}'), 'sig_test')).to.deep.equal({ received: true, duplicate: true });
    expect(subject.events.markProcessed.called).to.equal(false);
  });

  it('throws after marking new webhook processing failures so Stripe can retry', async () => {
    const subject = createWebhookSubject({
      id: 'evt_bad',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_bad',
          status: 'active',
          metadata: {}
        }
      }
    });

    let thrown: unknown;
    try {
      await subject.service.handle(Buffer.from('{}'), 'sig_test');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).to.be.instanceOf(Error);
    expect(subject.events.markFailed.calledOnceWith(55)).to.equal(true);
    expect(subject.events.recordAttempt.calledWithMatch({ providerEventRowId: 55, triggeredBy: 'webhook', status: 'failed' })).to.equal(true);
  });

  it('maps active cancel_at subscription events as scheduled cancellation', async () => {
    const subject = createSubject({
      id: 'evt_sub_update',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_1',
          status: 'active',
          cancel_at_period_end: false,
          cancel_at: 1783571782,
          current_period_start: 1780979782,
          current_period_end: 1783571782,
          metadata: {
            billing_account_id: '121',
            product_code: 'example_notes',
            plan_code: 'pro_monthly',
            account_id: '2'
          }
        }
      }
    });

    await subject.service.reprocess(44, 'test');

    expect(subject.billing.upsertSubscriptionFromProvider.calledOnce).to.equal(true);
    expect(subject.billing.upsertSubscriptionFromProvider.firstCall.args[0]).to.include({
      provider: 'stripe',
      providerSubscriptionId: 'sub_1',
      billingAccountId: 121,
      productCode: 'example_notes',
      planCode: 'pro_monthly',
      status: 'active',
      cancelAtPeriodEnd: true,
      rawProviderStatus: 'active'
    });
    expect(subject.billing.upsertSubscriptionFromProvider.firstCall.args[0].currentPeriodEnd.toISOString()).to.equal('2026-07-09T04:36:22.000Z');
  });

  it('marks a mirrored Checkout session expired when Stripe reports expiration', async () => {
    const subject = createSubject({
      id: 'evt_checkout_expired',
      type: 'checkout.session.expired',
      data: {
        object: {
          id: 'cs_expired',
          metadata: {
            billing_account_id: '121',
            product_code: 'example_notes',
            plan_code: 'personal_monthly',
            account_id: '2'
          }
        }
      }
    });
    subject.checkoutSessions.findByProviderSession.resolves({ id: 73, status: 'created' });

    await subject.service.reprocess(44, 'test');

    expect(subject.checkoutSessions.findByProviderSession.calledOnceWith('stripe', 'cs_expired')).to.equal(true);
    expect(subject.checkoutSessions.markExpired.calledOnceWith(73)).to.equal(true);
    expect(subject.timeline.append.calledWithMatch({
      eventType: 'checkout.session.expired',
      provider: 'stripe',
      providerResourceId: 'cs_expired'
    })).to.equal(true);
  });

  it('keeps an already completed mirrored Checkout session terminal when expiration arrives late', async () => {
    const subject = createSubject({
      id: 'evt_checkout_expired_late',
      type: 'checkout.session.expired',
      data: { object: { id: 'cs_completed', metadata: { product_code: 'example_notes' } } }
    });
    subject.checkoutSessions.findByProviderSession.resolves({ id: 74, status: 'completed' });

    await subject.service.reprocess(44, 'test');

    expect(subject.checkoutSessions.markExpired.called).to.equal(false);
    expect(subject.timeline.append.calledWithMatch({
      eventType: 'checkout.session.expired',
      providerResourceId: 'cs_completed'
    })).to.equal(true);
  });

  it('keeps an unknown external Checkout expiration timeline-only', async () => {
    const subject = createSubject({
      id: 'evt_checkout_expired_external',
      type: 'checkout.session.expired',
      data: { object: { id: 'cs_external', metadata: { product_code: 'external' } } }
    });

    await subject.service.reprocess(44, 'test');

    expect(subject.checkoutSessions.findByProviderSession.calledOnceWith('stripe', 'cs_external')).to.equal(true);
    expect(subject.checkoutSessions.markExpired.called).to.equal(false);
    expect(subject.timeline.append.calledWithMatch({
      eventType: 'checkout.session.expired',
      providerResourceId: 'cs_external'
    })).to.equal(true);
  });

  it('maps active subscriptions with cleared cancel_at values as renewing', async () => {
    const subject = createSubject({
      id: 'evt_sub_resume',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_1',
          status: 'active',
          cancel_at_period_end: false,
          cancel_at: null,
          current_period_start: 1780979782,
          current_period_end: 1783571782,
          metadata: {
            billing_account_id: '121',
            product_code: 'example_notes',
            plan_code: 'pro_monthly',
            account_id: '2'
          }
        }
      }
    });

    await subject.service.reprocess(44, 'test');

    expect(subject.billing.upsertSubscriptionFromProvider.calledOnce).to.equal(true);
    expect(subject.billing.upsertSubscriptionFromProvider.firstCall.args[0]).to.include({
      provider: 'stripe',
      providerSubscriptionId: 'sub_1',
      billingAccountId: 121,
      productCode: 'example_notes',
      planCode: 'pro_monthly',
      status: 'active',
      cancelAtPeriodEnd: false,
      rawProviderStatus: 'active'
    });
    expect(subject.billing.upsertSubscriptionFromProvider.firstCall.args[0].currentPeriodEnd.toISOString()).to.equal('2026-07-09T04:36:22.000Z');
  });
});
