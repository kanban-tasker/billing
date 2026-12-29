import { expect } from 'chai';
import sinon from 'sinon';
import { GooglePlayPublisherClient } from '../../../../../../src/modules/google-play/infrastructure/publisher/GooglePlayPublisherClient.js';
import { GooglePlayPublisherError } from '../../../../../../src/modules/google-play/domain/GooglePlayPublisher.js';

describe('GooglePlayPublisherClient', () => {
  afterEach(() => sinon.restore());

  describe('getPurchase', () => {
    for (const status of [403, 404, 410, 429, 503]) {
      it(`retains HTTP ${status} for safe diagnostics without altering retry classification`, async () => {
        sinon.stub(globalThis, 'fetch').resolves(new Response('private provider body', { status }));
        const client = new GooglePlayPublisherClient(config(), { getAccessToken: sinon.stub().resolves('private-access-token') });
        const [result] = await Promise.allSettled([client.getPurchase({
          packageName: 'org.example.notes', productId: 'personal_monthly',
          productType: 'subscription', purchaseToken: 'private-purchase-token'
        })]);
        if (result?.status !== 'rejected') throw new Error('Expected Publisher failure.');
        expect(result.reason).to.be.instanceOf(GooglePlayPublisherError);
        expect(result.reason).to.include({ httpStatus: status, retryable: status === 429 || status === 503 });
        expect(result.reason.code).to.equal(status === 403 ? 'publisher_configuration_error'
          : status === 404 || status === 410 ? 'purchase_not_found' : `publisher_http_${status}`);
        expect(JSON.stringify(result.reason)).not.to.contain('private');
      });
    }

    it('does not use a pending or declined top-level order as a paid line-item order', async () => {
      sinon.stub(globalThis, 'fetch').resolves(new Response(JSON.stringify({
        subscriptionState: 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD', latestOrderId: 'declined-attempt',
        lineItems: [{ productId: 'personal_monthly' }]
      })));
      const client = new GooglePlayPublisherClient(config(), { getAccessToken: sinon.stub().resolves('access-token') });
      const snapshot = await client.getPurchase({
        packageName: 'com.example', productId: 'personal_monthly', productType: 'subscription', purchaseToken: 'fixture'
      });
      expect(snapshot.latestOrderId).to.equal(null);
    });

    it('keeps an aborted authentication attempt retryable without calling Publisher or leaking credentials', async () => {
      const publisherFetch = sinon.stub(globalThis, 'fetch');
      const client = new GooglePlayPublisherClient(config(), {
        getAccessToken: sinon.stub().rejects(new DOMException('secret-auth-response', 'AbortError'))
      });
      const result = await Promise.allSettled([client.getPurchase({
        packageName: 'org.example.notes',
        productId: 'ai_credits_500',
        productType: 'one_time',
        purchaseToken: 'secret-purchase-token'
      })]);
      expect(result[0]!.status).to.equal('rejected');
      if (result[0]!.status !== 'rejected') throw new Error('Expected retryable authentication failure.');
      expect(result[0]!.reason).to.be.instanceOf(GooglePlayPublisherError);
      expect(result[0]!.reason).to.include({ code: 'publisher_auth_request_failed', retryable: true });
      expect(result[0]!.reason.message).not.to.contain('secret');
      expect(publisherFetch.called).to.equal(false);
    });

    it('normalizes a subscription grace period without logging or returning its token', async () => {
      sinon.stub(globalThis, 'fetch').resolves(new Response(JSON.stringify({
        subscriptionState: 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
        acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
        startTime: '2026-08-01T00:00:00Z',
        externalAccountIdentifiers: { obfuscatedExternalAccountId: 'opaque-account' },
        lineItems: [{
          productId: 'personal_monthly',
          expiryTime: '2026-09-01T00:00:00Z',
          autoRenewingPlan: { autoRenewEnabled: true },
          offerDetails: { basePlanId: 'monthly' },
          latestSuccessfulOrderId: 'order-1'
        }]
      }), { status: 200 }));
      const client = new GooglePlayPublisherClient(config(), { getAccessToken: sinon.stub().resolves('access-token') });

      const result = await client.getPurchase({
        packageName: 'org.example.notes',
        productId: 'personal_monthly',
        productType: 'subscription',
        purchaseToken: 'reusable-secret-token'
      });

      expect(result).to.include({
        purchaseState: 'grace_period',
        rawProviderStatus: 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
        acknowledgementState: 'pending',
        basePlanId: 'monthly',
        obfuscatedAccountId: 'opaque-account',
        quantity: 1
      });
      expect(JSON.stringify(result)).not.to.contain('reusable-secret-token');
    });

    it('classifies Publisher configuration failures without including the purchase token', async () => {
      sinon.stub(globalThis, 'fetch').resolves(new Response('{}', { status: 403 }));
      const client = new GooglePlayPublisherClient(config(), { getAccessToken: sinon.stub().resolves('access-token') });

      let thrown: unknown;
      try {
        await client.getPurchase({
          packageName: 'org.example.notes',
          productId: 'personal_monthly',
          productType: 'subscription',
          purchaseToken: 'must-not-appear'
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).to.be.instanceOf(GooglePlayPublisherError);
      expect((thrown as GooglePlayPublisherError).code).to.equal('publisher_configuration_error');
      expect(String((thrown as Error).message)).not.to.contain('must-not-appear');
    });

    it('classifies network failures as retryable without exposing the purchase token', async () => {
      sinon.stub(globalThis, 'fetch').rejects(new Error('socket failed'));
      const client = new GooglePlayPublisherClient(config(), { getAccessToken: sinon.stub().resolves('access-token') });

      let thrown: unknown;
      try {
        await client.getPurchase({
          packageName: 'org.example.notes',
          productId: 'personal_monthly',
          productType: 'subscription',
          purchaseToken: 'network-secret-token'
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).to.be.instanceOf(GooglePlayPublisherError);
      expect((thrown as GooglePlayPublisherError).retryable).to.equal(true);
      expect(String((thrown as Error).message)).not.to.contain('network-secret-token');
    });

    it('normalizes every access-significant subscription state', async () => {
      const cases = [
        ['SUBSCRIPTION_STATE_PENDING', 'pending'],
        ['SUBSCRIPTION_STATE_ACTIVE', 'active'],
        ['SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'grace_period'],
        ['SUBSCRIPTION_STATE_CANCELED', 'canceled'],
        ['SUBSCRIPTION_STATE_ON_HOLD', 'on_hold'],
        ['SUBSCRIPTION_STATE_PAUSED', 'paused'],
        ['SUBSCRIPTION_STATE_EXPIRED', 'expired']
      ] as const;
      const fetchStub = sinon.stub(globalThis, 'fetch');
      for (const [rawState] of cases) {
        fetchStub.onCall(fetchStub.callCount).resolves(new Response(JSON.stringify({
          subscriptionState: rawState,
          acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
          lineItems: [{ productId: 'personal_monthly', offerDetails: { basePlanId: 'monthly' } }]
        }), { status: 200 }));
        const client = new GooglePlayPublisherClient(config(), { getAccessToken: sinon.stub().resolves('access-token') });
        const result = await client.getPurchase({
          packageName: 'org.example.notes',
          productId: 'personal_monthly',
          productType: 'subscription',
          purchaseToken: `token-${rawState}`
        });
        expect(result.purchaseState, rawState).to.equal(cases.find(([state]) => state === rawState)![1]);
      }
    });
  });

  describe('finalization', () => {
    it('accepts empty success responses for acknowledgement and consumption', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      const client = new GooglePlayPublisherClient(config(), { getAccessToken: sinon.stub().resolves('access-token') });
      const input = { packageName: 'com.example', productId: 'sku', purchaseToken: 'example-token' };
      for (const status of [200, 204]) {
        fetchStub.callsFake(async () => new Response(null, { status }));
        await client.acknowledgeSubscription(input);
        await client.consumeProduct(input);
        expect(fetchStub.lastCall.args[1]?.body).to.equal(undefined);
      }
    });
  });

  describe('listVoidedPurchases', () => {
    it('requires a response document before a sweep can finish', async () => {
      sinon.stub(globalThis, 'fetch').resolves(new Response(null, { status: 204 }));
      const client = new GooglePlayPublisherClient(config(), { getAccessToken: sinon.stub().resolves('access-token') });
      const error = await client.listVoidedPurchases({ packageName: 'com.example' }).catch(failure => failure);
      expect(error).to.include({ code: 'publisher_invalid_response', retryable: true });
    });

    it('requests the full provider window on bootstrap and fails an incomplete page', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch').resolves(new Response(JSON.stringify({
        voidedPurchases: [{ orderId: 'missing-token' }]
      })));
      const client = new GooglePlayPublisherClient(config(), { getAccessToken: sinon.stub().resolves('access-token') });
      const error = await client.listVoidedPurchases({ packageName: 'com.example' }).catch(failure => failure);
      expect(error.code).to.equal('publisher_invalid_response');
      expect(new URL(String(fetchStub.firstCall.args[0])).searchParams.has('startTime')).to.equal(false);
    });

    it('rejects malformed pagination instead of silently ending a sweep', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      const client = new GooglePlayPublisherClient(config(), { getAccessToken: sinon.stub().resolves('access-token') });
      for (const tokenPagination of [42, { nextPageToken: 42 }, { nextPageToken: ' ' }]) {
        fetchStub.resolves(new Response(JSON.stringify({ tokenPagination })));
        const error = await client.listVoidedPurchases({ packageName: 'com.example' }).catch(failure => failure);
        expect(error.code).to.equal('publisher_invalid_pagination');
        expect(error.retryable).to.equal(true);
      }
    });

    it('follows Publisher pagination and returns every valid voided purchase', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.onFirstCall().resolves(new Response(JSON.stringify({
        voidedPurchases: [{
          purchaseToken: 'token-one',
          orderId: 'order-one',
          voidedTimeMillis: '1785542400000',
          voidedReason: 1,
          voidedSource: 0,
          voidedQuantity: 1
        }],
        tokenPagination: { nextPageToken: 'next-page' }
      }), { status: 200 }));
      fetchStub.onSecondCall().resolves(new Response(JSON.stringify({
        voidedPurchases: [{
          purchaseToken: 'token-two',
          orderId: 'order-two',
          voidedTimeMillis: '1785628800000',
          voidedReason: 2,
          voidedSource: 1,
          voidedQuantity: 1
        }],
        tokenPagination: { previousPageToken: 'previous', nextPageToken: null }
      }), { status: 200 }));
      const client = new GooglePlayPublisherClient(config(), { getAccessToken: sinon.stub().resolves('access-token') });

      const result = await client.listVoidedPurchases({
        packageName: 'org.example.notes',
        startTime: new Date('2026-08-01T00:00:00Z')
      });

      expect(result.map((purchase) => purchase.purchaseToken)).to.deep.equal(['token-one', 'token-two']);
      expect(result.map((purchase) => purchase.reason)).to.deep.equal(['1', '2']);
      expect(String(fetchStub.firstCall.args[0])).to.contain('type=1');
      expect(String(fetchStub.firstCall.args[0])).to.contain('includeQuantityBasedPartialRefund=true');
      expect(String(fetchStub.secondCall.args[0])).to.contain('token=next-page');
    });
  });
});

function config() {
  return {
    getString: (key: string) => key.endsWith('publisherBaseUrl') ? 'https://androidpublisher.googleapis.com' : '',
    getNumber: () => 1000
  } as any;
}
