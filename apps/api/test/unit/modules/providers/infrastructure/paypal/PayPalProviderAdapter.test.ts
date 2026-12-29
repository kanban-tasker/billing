import { expect } from 'chai';
import sinon from 'sinon';
import { configService } from '../../../../../../src/config.js';
import { HttpError } from '../../../../../../src/http/errors.js';
import { PayPalProviderAdapter } from '../../../../../../src/modules/providers/infrastructure/paypal/PayPalProviderAdapter.js';

describe('PayPalProviderAdapter', () => {
  let fetchStub: sinon.SinonStub;
  let getString: sinon.SinonStub;
  let getOptionalString: sinon.SinonStub;

  beforeEach(() => {
    fetchStub = sinon.stub(globalThis, 'fetch');
    getString = sinon.stub(configService, 'getString').callsFake((key) => {
      if (key === 'paypal.baseUrl') return 'https://api-m.sandbox.paypal.com';
      return '';
    });
    getOptionalString = sinon.stub(configService, 'getOptionalString').callsFake((key) => {
      if (key === 'paypal.clientId') return 'client-id';
      if (key === 'paypal.clientSecret') return 'client-secret';
      if (key === 'paypal.webhookId') return 'webhook-id';
      return undefined;
    });
  });

  afterEach(() => {
    fetchStub.restore();
    getString.restore();
    getOptionalString.restore();
  });

  function tokenResponse() {
    return new Response(JSON.stringify({ access_token: 'token', expires_in: 3600 }), { status: 200 });
  }

  describe('legacy deletion environment evidence', () => {
    for (const binding of ['billing:2:notesx:personal', 'billing:3:notesx:personal', 'billing:2:other:personal', '']) {
      it(`checks provider-side account/product binding: ${binding}`, async () => {
        fetchStub.onFirstCall().resolves(tokenResponse());
        fetchStub.onSecondCall().resolves(new Response(JSON.stringify({ id: 'SUB-one', custom_id: binding }), { status: 200 }));
        const adapter = new PayPalProviderAdapter();
        const result = await adapter.verifiedSubscriptionEnvironment({ providerSubscriptionId: 'SUB-one', billingAccountId: 2, productCode: 'notesx' });
        expect(result).equal(binding === 'billing:2:notesx:personal' ? 'sandbox' : null);
        expect(fetchStub.secondCall.args[0]).equal('https://api-m.sandbox.paypal.com/v1/billing/subscriptions/SUB-one');
        expect(fetchStub.secondCall.args[1].method).equal('GET');
      });
    }
  });

  describe('subscription operation identity', () => {
    for (const action of ['cancel', 'resume'] as const) {
      it(`forwards the durable ${action} key without retrying a lost response`, async () => {
        fetchStub.onFirstCall().resolves(tokenResponse());
        fetchStub.onSecondCall().rejects(new Error('Response lost'));
        const adapter = new PayPalProviderAdapter();
        const input = { providerSubscriptionId: 'SUB-identity', idempotencyKey: 'persisted-operation-key' };
        const result = await Promise.allSettled([
          action === 'cancel'
            ? adapter.cancelSubscription({ ...input, mode: 'immediate' })
            : adapter.resumeSubscription(input)
        ]);
        expect(result[0]?.status).to.equal('rejected');
        expect((fetchStub.secondCall.args[1] as RequestInit).headers).to.include({
          'PayPal-Request-Id': input.idempotencyKey
        });
        expect(fetchStub.callCount).to.equal(2);
      });
    }
  });

  describe('createCheckoutSession', () => {
    it('creates one-time Orders v2 checkout with PayPal request id', async () => {
      fetchStub.onFirstCall().resolves(tokenResponse());
      fetchStub.onSecondCall().resolves(
        new Response(
          JSON.stringify({
            id: 'ORDER-1',
            links: [{ rel: 'approve', href: 'https://paypal.test/approve' }]
          }),
          { status: 200 }
        )
      );
      const adapter = new PayPalProviderAdapter();

      const result = await adapter.createCheckoutSession({
        mode: 'payment',
        billingAccountId: 10,
        providerCustomerId: 'paypal-account-10',
        providerPriceId: 'paypal-price',
        unitAmount: 500,
        currency: 'usd',
        idempotencyKey: 'billing:checkout:test',
        successUrl: 'https://app.test/success',
        cancelUrl: 'https://app.test/cancel',
        metadata: { product_code: 'example_notes', plan_code: 'premium_themes_pack' }
      });

      const [, request] = fetchStub.secondCall.args;
      const body = JSON.parse(String((request as RequestInit).body));
      expect(result.checkoutUrl).to.equal('https://paypal.test/approve');
      expect(fetchStub.secondCall.args[0]).to.equal('https://api-m.sandbox.paypal.com/v2/checkout/orders');
      expect((request as RequestInit).headers).to.include({ 'PayPal-Request-Id': 'billing:checkout:test' });
      expect(body.intent).to.equal('CAPTURE');
      expect(body.purchase_units[0].amount).to.deep.equal({ currency_code: 'USD', value: '5.00' });
    });

    it('creates subscription checkout from a mapped PayPal plan id', async () => {
      fetchStub.onFirstCall().resolves(tokenResponse());
      fetchStub.onSecondCall().resolves(
        new Response(
          JSON.stringify({
            id: 'SUB-1',
            status: 'APPROVAL_PENDING',
            links: [{ rel: 'approve', href: 'https://paypal.test/subscription' }]
          }),
          { status: 200 }
        )
      );
      const adapter = new PayPalProviderAdapter();

      const result = await adapter.createCheckoutSession({
        mode: 'subscription',
        billingAccountId: 10,
        providerCustomerId: 'paypal-account-10',
        providerPriceId: 'P-PLAN',
        idempotencyKey: 'billing:checkout:sub',
        successUrl: 'https://app.test/success',
        cancelUrl: 'https://app.test/cancel',
        metadata: { product_code: 'example_notes', plan_code: 'pro_monthly' }
      });

      const body = JSON.parse(String((fetchStub.secondCall.args[1] as RequestInit).body));
      expect(result.providerSessionId).to.equal('SUB-1');
      expect(fetchStub.secondCall.args[0]).to.equal('https://api-m.sandbox.paypal.com/v1/billing/subscriptions');
      expect(body.plan_id).to.equal('P-PLAN');
    });
  });

  describe('verifyWebhook', () => {
    it('rejects missing verification headers before webhook config is required', async () => {
      getOptionalString.restore();
      getOptionalString = sinon.stub(configService, 'getOptionalString').returns(undefined);
      const adapter = new PayPalProviderAdapter();

      let thrown: unknown;
      try {
        await adapter.verifyWebhook(
          Buffer.from(JSON.stringify({ id: 'WH-unsigned', event_type: 'PAYMENT.CAPTURE.COMPLETED' })),
          'paypal',
          {}
        );
      } catch (error) {
        thrown = error;
      }

      expect(thrown).to.be.instanceOf(HttpError);
      expect((thrown as HttpError).status).to.equal(400);
      expect((thrown as HttpError).detail).to.equal('Missing PayPal webhook verification headers.');
      expect(fetchStub.called).to.equal(false);
    });

    it('verifies webhook signatures by calling PayPal verification endpoint', async () => {
      fetchStub.onFirstCall().resolves(tokenResponse());
      fetchStub
        .onSecondCall()
        .resolves(new Response(JSON.stringify({ verification_status: 'SUCCESS' }), { status: 200 }));
      const adapter = new PayPalProviderAdapter();

      const event = await adapter.verifyWebhook(
        Buffer.from(JSON.stringify({ id: 'WH-1', event_type: 'PAYMENT.CAPTURE.COMPLETED' })),
        'paypal',
        {
          'paypal-transmission-id': 'transmission',
          'paypal-transmission-time': 'time',
          'paypal-cert-url': 'https://paypal.test/cert',
          'paypal-auth-algo': 'SHA256withRSA',
          'paypal-transmission-sig': 'sig'
        }
      );

      const body = JSON.parse(String((fetchStub.secondCall.args[1] as RequestInit).body));
      expect(event.providerEventId).to.equal('WH-1');
      expect(fetchStub.secondCall.args[0]).to.equal(
        'https://api-m.sandbox.paypal.com/v1/notifications/verify-webhook-signature'
      );
      expect(body.webhook_id).to.equal('webhook-id');
      expect(body.transmission_id).to.equal('transmission');
    });
  });

  describe('createRefund/resumeSubscription/changeSubscriptionPlan', () => {
    it('constructs refund, resume, and revise requests', async () => {
      fetchStub.onCall(0).resolves(tokenResponse());
      fetchStub
        .onCall(1)
        .resolves(
          new Response(
            JSON.stringify({ id: 'REF-1', status: 'COMPLETED', amount: { currency_code: 'USD', value: '5.00' } }),
            { status: 200 }
          )
        );
      fetchStub.onCall(2).resolves(new Response(null, { status: 204 }));
      fetchStub
        .onCall(3)
        .resolves(
          new Response(
            JSON.stringify({
              id: 'SUB-1',
              status: 'APPROVAL_PENDING',
              links: [{ rel: 'approve', href: 'https://paypal.test/revise' }]
            }),
            { status: 200 }
          )
        );
      const adapter = new PayPalProviderAdapter();

      const refund = await adapter.createRefund({
        providerChargeId: 'CAPTURE-1',
        amount: 500,
        idempotencyKey: 'refund-key'
      });
      await adapter.resumeSubscription({ providerSubscriptionId: 'SUB-1' });
      const revised = await adapter.changeSubscriptionPlan({
        providerSubscriptionId: 'SUB-1',
        providerPriceId: 'P-NEW',
        returnUrl: 'https://app.test/success',
        cancelUrl: 'https://app.test/cancel'
      });

      expect(refund.providerRefundId).to.equal('REF-1');
      expect(fetchStub.getCall(1).args[0]).to.equal(
        'https://api-m.sandbox.paypal.com/v2/payments/captures/CAPTURE-1/refund'
      );
      expect(fetchStub.getCall(2).args[0]).to.equal(
        'https://api-m.sandbox.paypal.com/v1/billing/subscriptions/SUB-1/activate'
      );
      expect(fetchStub.getCall(3).args[0]).to.equal(
        'https://api-m.sandbox.paypal.com/v1/billing/subscriptions/SUB-1/revise'
      );
      expect(revised.approvalUrl).to.equal('https://paypal.test/revise');
    });
  });

  describe('finalizeCheckoutSession', () => {
    it('finalizes an approved one-time order by capturing it', async () => {
      fetchStub.onCall(0).resolves(tokenResponse());
      fetchStub
        .onCall(1)
        .resolves(new Response(JSON.stringify({ id: 'ORDER-1', status: 'APPROVED' }), { status: 200 }));
      fetchStub.onCall(2).resolves(
        new Response(
          JSON.stringify({
            id: 'ORDER-1',
            status: 'COMPLETED',
            purchase_units: [
              {
                payments: {
                  captures: [
                    {
                      id: 'CAPTURE-1',
                      status: 'COMPLETED',
                      amount: { currency_code: 'USD', value: '5.00' }
                    }
                  ]
                }
              }
            ]
          }),
          { status: 200 }
        )
      );
      const adapter = new PayPalProviderAdapter();

      const result = await adapter.finalizeCheckoutSession({ providerSessionId: 'ORDER-1', mode: 'payment' });

      expect(fetchStub.getCall(1).args[0]).to.equal('https://api-m.sandbox.paypal.com/v2/checkout/orders/ORDER-1');
      expect(fetchStub.getCall(2).args[0]).to.equal(
        'https://api-m.sandbox.paypal.com/v2/checkout/orders/ORDER-1/capture'
      );
      expect(result.capture).to.include({
        providerPaymentIntentId: 'ORDER-1',
        providerChargeId: 'CAPTURE-1',
        status: 'COMPLETED',
        amount: 500,
        currency: 'usd'
      });
    });

    it('finalizes a PayPal subscription by retrieving its provider status', async () => {
      fetchStub.onCall(0).resolves(tokenResponse());
      fetchStub.onCall(1).resolves(new Response(JSON.stringify({ id: 'SUB-1', status: 'ACTIVE' }), { status: 200 }));
      const adapter = new PayPalProviderAdapter();

      const result = await adapter.finalizeCheckoutSession({ providerSessionId: 'SUB-1', mode: 'subscription' });

      expect(fetchStub.getCall(1).args[0]).to.equal('https://api-m.sandbox.paypal.com/v1/billing/subscriptions/SUB-1');
      expect(result.subscription).to.include({
        providerSubscriptionId: 'SUB-1',
        status: 'active',
        rawStatus: 'ACTIVE'
      });
    });
  });
});
