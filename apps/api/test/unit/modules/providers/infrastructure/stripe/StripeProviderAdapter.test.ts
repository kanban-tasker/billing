import { expect } from 'chai';
import sinon from 'sinon';
import type Stripe from 'stripe';
import type { CreateCheckoutSessionInput } from '@billing/core';
import { StripeProviderAdapter } from '../../../../../../src/modules/providers/infrastructure/stripe/StripeProviderAdapter.js';

describe('StripeProviderAdapter', () => {
  describe('deletion evidence', () => {
    const input = { providerSubscriptionId: 'sub_one', billingAccountId: 2, productCode: 'notesx' };
    for (const live of [false, true]) {
      it(`uses confirmed livemode ${live} and exact ownership`, async () => {
        const retrieve = sinon.stub().resolves({ id: 'sub_one', livemode: live, metadata: { billing_account_id: '2', product_code: 'notesx' } });
        const adapter = new StripeProviderAdapter({ subscriptions: { retrieve } } as unknown as Stripe);
        expect(await adapter.verifiedSubscriptionEnvironment(input)).equal(live ? 'production' : 'test');
      });
    }
    for (const change of [{ id: 'other' }, { livemode: undefined },
      { metadata: { billing_account_id: '3', product_code: 'notesx' } }, { metadata: { billing_account_id: '2', product_code: 'other' } }]) {
      it('rejects mismatched or incomplete evidence', async () => {
        const retrieve = sinon.stub().resolves({ id: 'sub_one', livemode: false, metadata: { billing_account_id: '2', product_code: 'notesx' }, ...change });
        const adapter = new StripeProviderAdapter({ subscriptions: { retrieve } } as unknown as Stripe);
        expect(await adapter.verifiedSubscriptionEnvironment(input)).equal(null);
      });
    }
    for (const status of ['active', 'canceled']) {
      it(`confirms cancellation from ${status}`, async () => {
        const canceled = { id: 'sub_one', status: 'canceled', cancel_at_period_end: false };
        const retrieve = sinon.stub().resolves({ ...canceled, status }); const cancel = sinon.stub().resolves(canceled);
        const adapter = new StripeProviderAdapter({ subscriptions: { retrieve, cancel } } as unknown as Stripe);
        expect((await adapter.cancelSubscription({ providerSubscriptionId: 'sub_one', mode: 'immediate', idempotencyKey: 'same-key' })).status).equal('canceled');
        if (status === 'active') sinon.assert.calledOnceWithExactly(cancel, 'sub_one', {}, { idempotencyKey: 'same-key' });
        else sinon.assert.notCalled(cancel);
      });
    }
  });

  describe('createCheckoutSession', () => {
    const input: CreateCheckoutSessionInput = {
      mode: 'payment', billingAccountId: 42, providerCustomerId: 'cus_fixture',
      providerPriceId: 'price_fixture', successUrl: 'https://example.test/success',
      cancelUrl: 'https://example.test/cancel', idempotencyKey: 'frozen-checkout',
      metadata: { product_code: 'example_notes', plan_code: 'ai_credits_500' }
    };

    for (const label of [undefined, 'NOTESDEMO1', 'OTHERAPP', 'NOTES1 TASKER', 'BAD*LABEL', '', '123', '漢字']) {
      it(`preserves checkout parameters with optional label ${JSON.stringify(label)}`, async () => {
        const create = sinon.stub().resolves({ id: 'cs_fixture', url: 'https://checkout.stripe.com/fixture', expires_at: 100 });
        const adapter = new StripeProviderAdapter({ checkout: { sessions: { create } } } as unknown as Stripe);
        const result = await adapter.createCheckoutSession({ ...input, paymentStatementLabel: label });
        const expectedSuffix = ['NOTESDEMO1', 'OTHERAPP'].includes(label ?? '') ? label : undefined;

        sinon.assert.calledOnceWithExactly(create, {
          mode: 'payment', customer: input.providerCustomerId,
          line_items: [{ price: input.providerPriceId, quantity: 1 }],
          success_url: input.successUrl, cancel_url: input.cancelUrl, metadata: input.metadata,
          payment_intent_data: {
            metadata: input.metadata,
            ...(expectedSuffix ? { statement_descriptor_suffix: expectedSuffix } : {})
          }
        }, { idempotencyKey: input.idempotencyKey });
        expect(result).to.deep.equal({ provider: 'stripe', providerSessionId: 'cs_fixture',
          checkoutUrl: 'https://checkout.stripe.com/fixture', expiresAt: new Date(100_000) });
      });
    }

    it('does not alter subscription requests even if a payment label is present', async () => {
      const create = sinon.stub().resolves({ id: 'cs_subscription', url: 'https://checkout.stripe.com/fixture' });
      const adapter = new StripeProviderAdapter({ checkout: { sessions: { create } } } as unknown as Stripe);
      await adapter.createCheckoutSession({ ...input, mode: 'subscription', paymentStatementLabel: 'NOTESDEMO1' });
      expect(create.firstCall.args[0]).to.not.have.property('payment_intent_data');
      expect(create.firstCall.args[0].subscription_data).to.deep.equal({ metadata: input.metadata });
    });

    it('does not invent a Notes label for historical pending requests', async () => {
      const create = sinon.stub().resolves({ id: 'cs_old', url: 'https://checkout.stripe.com/fixture' });
      const adapter = new StripeProviderAdapter({ checkout: { sessions: { create } } } as unknown as Stripe);
      await adapter.createCheckoutSession(input);
      expect(create.firstCall.args[0].payment_intent_data).to.deep.equal({ metadata: input.metadata });
    });
  });

  describe('listReconciliationSnapshots', () => {
    it('classifies event expectations without filtering snapshots or changing resource scope', async () => {
      const eventTypes = [
        'charge.succeeded', 'charge.updated', 'payment_intent.created', 'payment_intent.succeeded',
        'checkout.session.completed', 'refund.created', 'charge.refunded', 'future.event'
      ];
      const events = sinon.stub().resolves({ data: eventTypes.map((type, index) => ({
        id: `evt_${index}`, type, created: 100, data: { object: { metadata: { product_code: 'fixture' } } }
      })) });
      const subscriptions = sinon.stub().resolves({ data: [{ id: 'sub_1', status: 'active', metadata: {} }] });
      const sessions = sinon.stub().resolves({ data: [{ id: 'cs_1', status: 'complete', metadata: {} }] });
      const refunds = sinon.stub().resolves({ data: [{ id: 're_1', status: 'succeeded' }] });
      const disputes = sinon.stub().resolves({ data: [{ id: 'dp_1', status: 'won' }] });
      const adapter = new StripeProviderAdapter({
        events: { list: events }, subscriptions: { list: subscriptions },
        checkout: { sessions: { list: sessions } }, refunds: { list: refunds }, disputes: { list: disputes }
      } as unknown as Stripe);

      const snapshots = await adapter.listReconciliationSnapshots({ limit: 20, createdAfter: new Date(100_000) });

      expect(snapshots).to.have.length(12);
      expect(snapshots.slice(0, 8).map(snapshot => snapshot.localRecordExpectation)).to.deep.equal([
        'not_ingested', 'not_ingested', 'not_ingested', 'not_ingested', 'required', 'required', 'required', 'required'
      ]);
      expect(snapshots[0]?.metadata).to.deep.include({ type: 'charge.succeeded', object_metadata: { product_code: 'fixture' } });
      expect(snapshots.slice(8).map(snapshot => snapshot.resourceType)).to.deep.equal([
        'subscription', 'checkout_session', 'refund', 'dispute'
      ]);
      expect(snapshots.slice(8).every(snapshot => snapshot.localRecordExpectation === undefined)).to.equal(true);

      for (const list of [events, subscriptions, sessions, refunds, disputes]) {
        sinon.assert.calledOnceWithExactly(list, { limit: 20, created: { gte: 100 } });
      }
    });
  });

  describe('updateCustomerContact', () => {
    it('carries the persisted deletion idempotency key to the provider', async () => {
      const update = sinon.stub().resolves({ id: 'cus_one' });
      const adapter = new StripeProviderAdapter({ customers: { update } } as unknown as Stripe);

      await adapter.updateCustomerContact({
        providerCustomerId: 'cus_one',
        email: null,
        displayName: null,
        idempotencyKey: 'frozen-deletion-key'
      });

      sinon.assert.calledOnceWithExactly(update, 'cus_one', {
        email: 'deleted+cus_one@deleted.invalid',
        name: 'Deleted account'
      }, { idempotencyKey: 'frozen-deletion-key' });
    });

    it('preserves the legacy adapter call when no idempotency key is supplied', async () => {
      const update = sinon.stub().resolves({ id: 'cus_one' });
      const adapter = new StripeProviderAdapter({ customers: { update } } as unknown as Stripe);

      await adapter.updateCustomerContact({ providerCustomerId: 'cus_one', displayName: null });

      sinon.assert.calledOnceWithExactly(update, 'cus_one', { name: 'Deleted account' });
    });
  });

  describe('finalizeCheckoutSession', () => {
    for (const risk of [
      { amount_refunded: 500, refunded: true, disputed: false },
      { amount_refunded: 100, refunded: false, disputed: true }
    ]) {
      it('reads current expanded charge refund and dispute state ' + JSON.stringify(risk), async () => {
        const retrieve = sinon
          .stub()
          .resolves({
            id: 'cs_1',
            payment_status: 'paid',
            amount_total: 500,
            currency: 'usd',
            payment_intent: { id: 'pi_1', latest_charge: { id: 'ch_1', ...risk } }
          });
        const adapter = new StripeProviderAdapter({ checkout: { sessions: { retrieve } } } as unknown as Stripe);
        const result = await adapter.finalizeCheckoutSession({ providerSessionId: 'cs_1', mode: 'payment' });
        expect(result.capture).to.include({
          refundedAmount: risk.amount_refunded,
          fullyRefunded: risk.refunded,
          disputed: risk.disputed
        });
        expect(retrieve.firstCall.args[1].expand).to.include('payment_intent.latest_charge');
      });
    }
    it('fails closed when a paid nonzero checkout has no inspectable charge', async () => {
      const adapter = new StripeProviderAdapter({
        checkout: {
          sessions: {
            retrieve: sinon.stub().resolves({
              id: 'cs_1',
              payment_status: 'paid',
              amount_total: 500,
              payment_intent: null
            })
          }
        }
      } as unknown as Stripe);
      try {
        await adapter.finalizeCheckoutSession({ providerSessionId: 'cs_1', mode: 'payment' });
        expect.fail('expected rejection');
      } catch (error) {
        expect((error as { code: string }).code).to.equal('billing_payment_state_unavailable');
      }
    });

    it('retrieves subscription checkout sessions with subscription period metadata', async () => {
      const retrieveSession = sinon.stub().resolves({
        id: 'cs_1',
        status: 'complete',
        customer: 'cus_1',
        subscription: {
          id: 'sub_1',
          status: 'active',
          current_period_start: 1777593600,
          current_period_end: 1780272000,
          cancel_at_period_end: false,
          metadata: { plan_code: 'pro_monthly' }
        }
      });
      const fakeStripe = {
        checkout: { sessions: { retrieve: retrieveSession } }
      } as unknown as Stripe;
      const adapter = new StripeProviderAdapter(fakeStripe);

      const result = await adapter.finalizeCheckoutSession({ providerSessionId: 'cs_1', mode: 'subscription' });

      expect(retrieveSession.firstCall.args[0]).to.equal('cs_1');
      expect(result.subscription).to.include({
        providerSubscriptionId: 'sub_1',
        status: 'active',
        rawStatus: 'active',
        cancelAtPeriodEnd: false
      });
      expect(result.subscription?.currentPeriodStart?.toISOString()).to.equal('2026-05-01T00:00:00.000Z');
      expect(result.subscription?.currentPeriodEnd?.toISOString()).to.equal('2026-06-01T00:00:00.000Z');
    });

    it('maps scheduled cancellation and item period metadata from checkout subscriptions', async () => {
      const retrieveSession = sinon.stub().resolves({
        id: 'cs_1',
        status: 'complete',
        customer: 'cus_1',
        subscription: {
          id: 'sub_1',
          status: 'active',
          cancel_at_period_end: false,
          cancel_at: 1783571782,
          items: {
            data: [
              {
                current_period_start: 1780979782,
                current_period_end: 1783571782
              }
            ]
          },
          metadata: { plan_code: 'pro_monthly' }
        }
      });
      const fakeStripe = {
        checkout: { sessions: { retrieve: retrieveSession } }
      } as unknown as Stripe;
      const adapter = new StripeProviderAdapter(fakeStripe);

      const result = await adapter.finalizeCheckoutSession({ providerSessionId: 'cs_1', mode: 'subscription' });

      expect(result.subscription).to.include({
        providerSubscriptionId: 'sub_1',
        status: 'active',
        rawStatus: 'active',
        cancelAtPeriodEnd: true
      });
      expect(result.subscription?.currentPeriodStart?.toISOString()).to.equal('2026-06-09T04:36:22.000Z');
      expect(result.subscription?.currentPeriodEnd?.toISOString()).to.equal('2026-07-09T04:36:22.000Z');
    });
  });

  describe('resumeSubscription/changeSubscriptionPlan/createRefund', () => {
    it('uses Stripe subscription resume, change-plan, and refund APIs', async () => {
      const update = sinon
        .stub()
        .onFirstCall()
        .resolves({ id: 'sub_1', status: 'active', cancel_at_period_end: false })
        .onSecondCall()
        .resolves({ id: 'sub_1', status: 'active' });
      const retrieve = sinon.stub().resolves({
        items: { data: [{ id: 'si_1', price: { id: 'price_old' } }] }
      });
      const fakeStripe = {
        subscriptions: { update, retrieve },
        refunds: { create: sinon.stub().resolves({ id: 're_1', status: 'succeeded', amount: 500, currency: 'usd' }) }
      } as unknown as Stripe;
      const adapter = new StripeProviderAdapter(fakeStripe);

      const resumed = await adapter.resumeSubscription({
        providerSubscriptionId: 'sub_1',
        idempotencyKey: 'resume-generation-key'
      });
      const changed = await adapter.changeSubscriptionPlan({
        providerSubscriptionId: 'sub_1',
        providerPriceId: 'price_new',
        idempotencyKey: 'change-key'
      });
      const refund = await adapter.createRefund({
        providerPaymentIntentId: 'pi_1',
        amount: 500,
        idempotencyKey: 'refund-key'
      });

      expect(resumed.status).to.equal('active');
      expect(changed.providerSubscriptionId).to.equal('sub_1');
      expect(update.firstCall.args[2]).to.include({ idempotencyKey: 'resume-generation-key' });
      expect(update.secondCall.args[1].items[0]).to.deep.equal({ id: 'si_1', price: 'price_new' });
      expect(update.secondCall.args[2]).to.include({ idempotencyKey: 'change-key' });
      expect(refund.providerRefundId).to.equal('re_1');
    });
  });

  describe('createRefund', () => {
    for (const scenario of [
      { name: 'payment intent', input: { providerPaymentIntentId: 'pi_1' }, expected: { payment_intent: 'pi_1' } },
      { name: 'charge fallback', input: { providerChargeId: 'ch_1' }, expected: { charge: 'ch_1' } },
      {
        name: 'payment intent when both references are persisted',
        input: { providerPaymentIntentId: 'pi_1', providerChargeId: 'ch_1' },
        expected: { payment_intent: 'pi_1' }
      }
    ]) {
      it(`sends exactly one payment reference: ${scenario.name}`, async () => {
        const create = sinon.stub().resolves({ id: 're_1', status: 'succeeded', amount: 499, currency: 'usd' });
        const adapter = new StripeProviderAdapter({ refunds: { create } } as unknown as Stripe);

        await adapter.createRefund({ ...scenario.input, amount: 499, idempotencyKey: 'persisted-refund-key' });

        expect(create.calledOnce).to.equal(true);
        expect(create.firstCall.args[0]).to.deep.equal({ ...scenario.expected, amount: 499 });
        expect(create.firstCall.args[1]).to.deep.equal({ idempotencyKey: 'persisted-refund-key' });
      });
    }
  });

});
