import { expect } from 'chai';
import sinon from 'sinon';
import {
  GooglePlayPurchaseService,
  googlePlaySubscriptionStatus
} from '../../../../../src/modules/google-play/application/GooglePlayPurchaseService.js';

describe('GooglePlayPurchaseService', () => {
  it('maps all authoritative Google subscription states to access behavior', () => {
    const expected = [
      ['pending', 'incomplete'],
      ['active', 'active'],
      ['grace_period', 'active'],
      ['on_hold', 'past_due'],
      ['paused', 'paused'],
      ['expired', 'canceled'],
      ['revoked', 'canceled']
    ] as const;
    for (const [purchaseState, status] of expected) {
      expect(googlePlaySubscriptionStatus(subscriptionSnapshot({ purchaseState })), purchaseState).to.equal(status);
    }
    expect(
      googlePlaySubscriptionStatus(
        subscriptionSnapshot({
          purchaseState: 'canceled',
          expiryTime: new Date('2099-01-01T00:00:00Z')
        })
      )
    ).to.equal('active');
  });

  describe('verify', () => {
    it('returns a retryable busy result before fulfillment when another path owns the token lock', async () => {
      const tokenHash = '9'.repeat(64);
      const mappings = { listActiveByProduct: sinon.stub() };
      const tokens = {
        storeToken: sinon.stub().resolves(tokenRecord({ purchaseTokenHash: tokenHash })),
        runWithOperationLock: async () => {
          throw Object.assign(new Error('Busy'), { status: 503, code: 'google_play_operation_busy' });
        },
        tryAcquireOperationLock: sinon.stub().resolves(false),
        releaseOperationLock: sinon.stub()
      };
      const publisher = {
        getPurchase: sinon.stub().resolves({
          productId: 'personal_monthly',
          productType: 'subscription'
        })
      };
      const service = new GooglePlayPurchaseService(
        { findRow: sinon.stub().resolves(null) } as any,
        mappings as any,
        tokens as any,
        {} as any,
        publisher as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        testAuthorization() as any,
        options()
      );

      let thrown: unknown;
      try {
        await service.verify('example_notes', {
          accountId: 'user-1',
          accountType: 'user',
          purchaseToken: 'contended-token',
          productId: 'personal_monthly',
          productType: 'subscription'
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown as { status: number; code: string }).to.include({
        status: 503,
        code: 'google_play_operation_busy'
      });
      expect(publisher.getPurchase.calledOnce).to.equal(true);
      expect(mappings.listActiveByProduct.notCalled).to.equal(true);
      expect(tokens.releaseOperationLock.notCalled).to.equal(true);
    });

    it('binds, fulfills, and queues server acknowledgement for an active subscription', async () => {
      const tokenHash = 'a'.repeat(64);
      const orderHash = 'b'.repeat(64);
      const snapshot = {
        providerEnvironment: 'production' as const,
        productId: 'personal_monthly',
        productType: 'subscription' as const,
        purchaseState: 'grace_period' as const,
        rawProviderStatus: 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
        acknowledgementState: 'pending' as const,
        consumptionState: 'not_required' as const,
        purchaseTime: new Date('2026-08-01T00:00:00Z'),
        expiryTime: new Date('2026-09-01T00:00:00Z'),
        cancelAtPeriodEnd: false,
        obfuscatedAccountId: 'opaque-account',
        basePlanId: 'monthly',
        linkedPurchaseToken: null,
        latestOrderId: 'order-1',
        quantity: 1
      };
      const mapping = {
        id: 1,
        productCode: 'example_notes',
        planCode: 'personal',
        provider: 'google_play',
        priceVariantCode: 'monthly',
        providerProductId: 'personal_monthly',
        providerPriceId: 'subscription:personal_monthly:monthly',
        lookupKey: null,
        currency: 'usd',
        unitAmount: 799,
        active: true,
        metadata: {
          packageName: 'org.example.notes',
          productType: 'subscription',
          basePlanId: 'monthly'
        },
        lastSyncedAt: null,
        createdAt: '2026-08-01T00:00:00Z',
        updatedAt: '2026-08-01T00:00:00Z'
      };
      const accounts = { findRow: sinon.stub().resolves(null), upsert: sinon.stub().resolves({ id: 7 }) };
      const mappings = { listActiveByProduct: sinon.stub().resolves([mapping]) };
      const reported = { reportedState: null as string | null, reportedRevision: 0 };
      const tokens = {
        storeToken: sinon.stub().resolves(tokenRecord({ purchaseTokenHash: tokenHash })),
        findByHash: sinon.stub().resolves(tokenRecord({ purchaseTokenHash: tokenHash })),
        getOrCreateAccountLink: sinon.stub().resolves({ obfuscatedAccountId: 'opaque-account' }),
        runWithOperationLock: async (_hash: string, operation: () => Promise<unknown>) => operation(),
        tryAcquireOperationLock: sinon.stub().resolves(true),
        releaseOperationLock: sinon.stub().resolves(),
        markActivityReported: async (_hash: string, state: string, revision: number) => {
          Object.assign(reported, { reportedState: state, reportedRevision: revision });
        },
        markFulfilled: sinon.stub().resolves(true),
        markFulfillmentFailed: sinon.stub().resolves(),
        clearReconciliationFailure: sinon.stub().resolves(),
        bindVerified: sinon.stub().callsFake(async (input: any) =>
          tokenRecord({
            ...reported, purchaseTokenHash: tokenHash,
            billingAccountId: input.billingAccountId,
            productCode: input.productCode,
            latestOrderIdHash: input.latestOrderIdHash,
            finalizationStatus: input.finalizationStatus
          })
        )
      };
      const hasher = { hash: sinon.stub().withArgs('order-1').returns(orderHash) };
      const publisher = { getPurchase: sinon.stub().resolves(snapshot) };
      const billing = { upsertSubscriptionFromProvider: sinon.stub().resolves() };
      const subscriptions = {
        findByProvider: sinon.stub().resolves({ id: 51 }),
        listRecent: sinon.stub().resolves([])
      };
      const timeline = { append: sinon.stub().resolves() };
      const jobs = { enqueue: sinon.stub().resolves({}) };
      const testPurchases = testAuthorization();
      const service = new GooglePlayPurchaseService(
        accounts as any,
        mappings as any,
        tokens as any,
        hasher as any,
        publisher as any,
        billing as any,
        subscriptions as any,
        {} as any,
        {} as any,
        {} as any,
        timeline as any,
        jobs as any,
        testPurchases as any,
        options()
      );

      const verify = () => service.verify('example_notes', {
        accountId: 'user-1',
        accountType: 'user',
        purchaseToken: 'raw-reusable-token',
        productId: 'personal_monthly',
        productType: 'subscription'
      });

      const result = await verify();
      expect(result).to.include({
        provider: 'google_play',
        productCode: 'example_notes',
        planCode: 'personal',
        status: 'active',
        fulfilled: true,
        subscriptionEntitled: true,
        finalizationStatus: 'pending'
      });
      expect(JSON.stringify(result)).not.to.contain('raw-reusable-token');
      expect(publisher.getPurchase.calledTwice).to.equal(true);
      expect(
        billing.upsertSubscriptionFromProvider.calledWithMatch({
          provider: 'google_play',
          providerSubscriptionId: tokenHash,
          status: 'active',
          rawProviderStatus: 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
          currentPeriodKey: orderHash
        })
      ).to.equal(true);
      expect(
        jobs.enqueue.calledWithMatch({
          jobType: 'google-play.finalize',
          payload: { purchaseTokenHash: tokenHash }
        })
      ).to.equal(true);
      expect(
        testPurchases.finalize.calledWithMatch({
          fulfillment: {
            kind: 'subscription',
            internalId: 51,
            providerResourceId: tokenHash
          }
        })
      ).to.equal(true);
      await verify();
      expect(timeline.append.callCount).to.equal(1);
      const day = 24 * 60 * 60_000;
      Object.assign(snapshot, { purchaseState: 'active', rawProviderStatus: 'SUBSCRIPTION_STATE_ACTIVE',
        acknowledgementState: 'completed', expiryTime: new Date(Date.now() + 30 * day) });
      await verify();
      const next = tokens.clearReconciliationFailure.lastCall.args[1] as Date;
      expect(next.getTime() - Date.now()).to.be.closeTo(day, 5000);
      snapshot.cancelAtPeriodEnd = true;
      await verify();
      expect(tokens.clearReconciliationFailure.lastCall.args[1]).to.equal(null);
      snapshot.cancelAtPeriodEnd = false;
      await verify();
      expect(timeline.append.callCount).to.equal(4);
      expect(new Set(timeline.append.args.map(([event]) => event.deduplicationKey)).size).to.equal(4);
      snapshot.expiryTime = new Date(Date.now() + day / 2);
      await verify();
      expect(tokens.clearReconciliationFailure.lastCall.args[1]).to.equal(null);
    });

    it('returns an inactive durable result when a voided subscription cannot be armed for finalization', async () => {
      const tokenHash = 'c'.repeat(64);
      const orderHash = 'd'.repeat(64);
      const voidedRecord = tokenRecord({
        purchaseTokenHash: tokenHash,
        billingAccountId: 7,
        productCode: 'example_notes',
        latestOrderIdHash: orderHash,
        voidedAt: new Date('2026-08-01T00:01:00Z')
      });
      const snapshot = subscriptionSnapshot({
        providerEnvironment: 'test',
        purchaseState: 'active',
        rawProviderStatus: 'SUBSCRIPTION_STATE_ACTIVE',
        latestOrderId: 'voided-order'
      });
      const mapping = {
        id: 1,
        productCode: 'example_notes',
        planCode: 'personal',
        provider: 'google_play',
        priceVariantCode: 'monthly',
        providerProductId: 'personal_monthly',
        providerPriceId: 'subscription:personal_monthly:monthly',
        lookupKey: null,
        currency: 'usd',
        unitAmount: 799,
        active: true,
        metadata: {
          packageName: 'org.example.notes',
          productType: 'subscription',
          basePlanId: 'monthly'
        },
        lastSyncedAt: null,
        createdAt: '2026-08-01T00:00:00Z',
        updatedAt: '2026-08-01T00:00:00Z'
      };
      const tokens = {
        storeToken: sinon.stub().resolves(voidedRecord),
        findByHash: sinon.stub().resolves(voidedRecord),
        getOrCreateAccountLink: sinon.stub().resolves({ obfuscatedAccountId: 'opaque-account' }),
        runWithOperationLock: async (_hash: string, operation: () => Promise<unknown>) => operation(),
        tryAcquireOperationLock: sinon.stub().resolves(true),
        releaseOperationLock: sinon.stub().resolves(),
        markActivityReported: sinon.stub().resolves(),
        markFulfilled: sinon.stub().resolves(false),
        markFulfillmentFailed: sinon.stub().resolves(),
        clearReconciliationFailure: sinon.stub().resolves(),
        bindVerified: sinon.stub().resolves(voidedRecord)
      };
      const billing = { upsertSubscriptionFromProvider: sinon.stub().resolves() };
      const jobs = { enqueue: sinon.stub().resolves({}) };
      const service = new GooglePlayPurchaseService(
        { findRow: sinon.stub().resolves({ id: 7 }) } as any,
        { listActiveByProduct: sinon.stub().resolves([mapping]) } as any,
        tokens as any,
        { hash: sinon.stub().withArgs('voided-order').returns(orderHash) } as any,
        { getPurchase: sinon.stub().resolves(snapshot) } as any,
        billing as any,
        { findByProvider: sinon.stub().resolves({ id: 51 }), listRecent: sinon.stub().resolves([]) } as any,
        {} as any,
        {} as any,
        {} as any,
        { append: sinon.stub().resolves() } as any,
        jobs as any,
        testAuthorization() as any,
        options()
      );

      const result = await service.verify('example_notes', {
        accountId: 'user-1',
        accountType: 'user',
        purchaseToken: 'voided-subscription-token',
        productId: 'personal_monthly',
        productType: 'subscription'
      });

      expect(result).to.include({
        status: 'canceled',
        fulfilled: false,
        subscriptionEntitled: false,
        finalizationStatus: 'not_required'
      });
      expect(billing.upsertSubscriptionFromProvider.calledWithMatch({ status: 'canceled' })).to.equal(true);
      expect(jobs.enqueue.notCalled).to.equal(true);
      expect(tokens.clearReconciliationFailure.calledOnceWithExactly(tokenHash, null)).to.equal(true);
    });

    it('rejects multi-quantity purchases before mapping or fulfillment', async () => {
      const mappings = { listActiveByProduct: sinon.stub() };
      const billing = { upsertSubscriptionFromProvider: sinon.stub() };
      const service = new GooglePlayPurchaseService(
        { findRow: sinon.stub().resolves(null), upsert: sinon.stub() } as any,
        mappings as any,
        {
          storeToken: sinon.stub().resolves(tokenRecord()),
          findByHash: sinon.stub().resolves(tokenRecord()),
          runWithOperationLock: async (_hash: string, operation: () => Promise<unknown>) => operation(),
          tryAcquireOperationLock: sinon.stub().resolves(true),
          releaseOperationLock: sinon.stub().resolves()
        } as any,
        {} as any,
        { getPurchase: sinon.stub().resolves({ quantity: 2 }) } as any,
        billing as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        testAuthorization() as any,
        options()
      );

      let thrown: unknown;
      try {
        await service.verify('example_notes', {
          accountId: 'user-1',
          accountType: 'user',
          purchaseToken: 'multi-quantity-token',
          productId: 'ai_credits_500',
          productType: 'one_time'
        });
      } catch (error) {
        thrown = error;
      }

      expect(String((thrown as Error).message)).to.contain('operator review');
      expect(mappings.listActiveByProduct.notCalled).to.equal(true);
      expect(billing.upsertSubscriptionFromProvider.notCalled).to.equal(true);
    });

    it('does not grant or consume a pending one-time purchase', async () => {
      const tokenHash = 'd'.repeat(64);
      const snapshot = {
        providerEnvironment: 'production' as const,
        productId: 'ai_credits_500',
        productType: 'one_time' as const,
        purchaseState: 'pending' as const,
        rawProviderStatus: 'PENDING',
        acknowledgementState: 'pending' as const,
        consumptionState: 'pending' as const,
        purchaseTime: null,
        expiryTime: null,
        cancelAtPeriodEnd: false,
        obfuscatedAccountId: 'opaque-account',
        basePlanId: null,
        linkedPurchaseToken: null,
        latestOrderId: 'pending-order',
        quantity: 1
      };
      const mapping = {
        id: 2,
        productCode: 'example_notes',
        planCode: 'ai_credits_500',
        provider: 'google_play',
        priceVariantCode: 'default',
        providerProductId: 'ai_credits_500',
        providerPriceId: 'one_time:ai_credits_500',
        lookupKey: null,
        currency: 'usd',
        unitAmount: 499,
        active: true,
        metadata: {
          packageName: 'org.example.notes',
          productType: 'one_time',
          creditAmount: 500
        },
        lastSyncedAt: null,
        createdAt: '2026-08-01T00:00:00Z',
        updatedAt: '2026-08-01T00:00:00Z'
      };
      const pendingRecord = tokenRecord({
        purchaseTokenHash: tokenHash,
        productId: 'ai_credits_500',
        productType: 'one_time'
      });
      const tokens = {
        storeToken: sinon.stub().resolves(pendingRecord),
        findByHash: sinon.stub().resolves(pendingRecord),
        getOrCreateAccountLink: sinon.stub().resolves({ obfuscatedAccountId: 'opaque-account' }),
        runWithOperationLock: async (_hash: string, operation: () => Promise<unknown>) => operation(),
        tryAcquireOperationLock: sinon.stub().resolves(true),
        releaseOperationLock: sinon.stub().resolves(),
        markActivityReported: sinon.stub().resolves(),
        markFulfilled: sinon.stub().resolves(true),
        markFulfillmentFailed: sinon.stub().resolves(),
        clearReconciliationFailure: sinon.stub().resolves(),
        bindVerified: sinon.stub().callsFake(async (input: any) =>
          tokenRecord({
            ...pendingRecord,
            billingAccountId: input.billingAccountId,
            productCode: input.productCode,
            latestOrderIdHash: input.latestOrderIdHash
          })
        )
      };
      const purchases = { upsertCompleted: sinon.stub() };
      const usage = {
        configuredPurchaseCreditAmount: sinon.stub(),
        grantPurchaseCredits: sinon.stub()
      };
      const productEvents = { publish: sinon.stub() };
      const jobs = { enqueue: sinon.stub() };
      const service = new GooglePlayPurchaseService(
        { findRow: sinon.stub().resolves(null), upsert: sinon.stub().resolves({ id: 7 }) } as any,
        { listActiveByProduct: sinon.stub().resolves([mapping]) } as any,
        tokens as any,
        { hash: sinon.stub().returns('f'.repeat(64)) } as any,
        { getPurchase: sinon.stub().resolves(snapshot) } as any,
        {} as any,
        {} as any,
        purchases as any,
        usage as any,
        productEvents as any,
        { append: sinon.stub() } as any,
        jobs as any,
        testAuthorization() as any,
        options()
      );

      const result = await service.verify('example_notes', {
        accountId: 'user-1',
        accountType: 'user',
        purchaseToken: 'pending-one-time-token',
        productId: 'ai_credits_500',
        productType: 'one_time'
      });

      expect(result).to.include({ status: 'pending', fulfilled: false, finalizationStatus: 'not_required' });
      expect(purchases.upsertCompleted.notCalled).to.equal(true);
      expect(usage.grantPurchaseCredits.notCalled).to.equal(true);
      expect(productEvents.publish.notCalled).to.equal(true);
      expect(jobs.enqueue.notCalled).to.equal(true);
    });

    it('finalizes a completed Google Play test credit-pack consumption', async () => {
      const fixture = completedOneTimeFixture();

      const result = await fixture.service.verify('example_notes', {
        accountId: 'user-1',
        accountType: 'user',
        purchaseToken: 'completed-one-time-token',
        productId: 'ai_credits_500',
        productType: 'one_time'
      });

      expect(result).to.include({ status: 'completed', fulfilled: true, purchaseId: 81 });
      expect(
        fixture.testPurchases.finalize.calledWithMatch({
          provider: 'google_play',
          providerEnvironment: 'test',
          purchaseKind: 'consumable',
          fulfillment: {
            kind: 'purchase',
            internalId: 81,
            providerResourceId: fixture.tokenHash
          }
        })
      ).to.equal(true);
    });

    it('does not report new fulfillment or finalize test consumption after a persisted refund', async () => {
      const fixture = completedOneTimeFixture();
      fixture.purchases.fulfillCheckout.resolves({
        purchase: { id: 81, status: 'refunded' },
        fulfilled: false,
        creditGrant: null,
        eventId: null
      });
      const result = await fixture.service.verify('example_notes', {
        accountId: 'user-1',
        accountType: 'user',
        purchaseToken: 'completed-one-time-token',
        productId: 'ai_credits_500',
        productType: 'one_time'
      });
      expect(result).to.include({ status: 'refunded', fulfilled: false, purchaseId: 81 });
      expect(fixture.testPurchases.finalize.notCalled).to.equal(true);
    });

    it('does not finalize a Google Play test consumption when credit fulfillment fails', async () => {
      const fixture = completedOneTimeFixture(new Error('credit fulfillment failed'));

      let thrown: unknown;
      try {
        await fixture.service.verify('example_notes', {
          accountId: 'user-1',
          accountType: 'user',
          purchaseToken: 'completed-one-time-token',
          productId: 'ai_credits_500',
          productType: 'one_time'
        });
      } catch (error) {
        thrown = error;
      }

      expect((thrown as Error).message).to.equal('credit fulfillment failed');
      expect(fixture.testPurchases.finalize.notCalled).to.equal(true);
      expect(fixture.tokens.markFulfillmentFailed.calledOnce).to.equal(true);
    });

    it('quarantines a consumed credit pack when server fulfillment evidence is missing', async () => {
      const fixture = completedOneTimeFixture(undefined, { consumed: true, existingPurchase: null });

      let thrown: unknown;
      try {
        await fixture.service.verify('example_notes', {
          accountId: 'user-1',
          accountType: 'user',
          purchaseToken: 'consumed-without-server-evidence',
          productId: 'ai_credits_500',
          productType: 'one_time'
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown as { status: number; code: string }).to.include({
        status: 409,
        code: 'google_play_purchase_quarantined'
      });
      expect(
        fixture.tokens.quarantine.calledOnceWithExactly(
          fixture.tokenHash,
          'google_play_consumed_without_fulfillment_evidence'
        )
      ).to.equal(true);
      expect(fixture.purchases.upsertCompleted.notCalled).to.equal(true);
      expect(fixture.tokens.markFulfillmentFailed.notCalled).to.equal(true);
    });
  });
});

function completedOneTimeFixture(
  creditError?: Error,
  recovery: { consumed?: boolean; existingPurchase?: unknown } = {}
) {
  const tokenHash = 'e'.repeat(64);
  const record = tokenRecord({
    purchaseTokenHash: tokenHash,
    productId: 'ai_credits_500',
    productType: 'one_time',
    providerEnvironment: 'test'
  });
  const snapshot = {
    providerEnvironment: 'test' as const,
    productId: 'ai_credits_500',
    productType: 'one_time' as const,
    purchaseState: 'active' as const,
    rawProviderStatus: 'PURCHASED',
    acknowledgementState: 'pending' as const,
    consumptionState: recovery.consumed ? ('completed' as const) : ('pending' as const),
    purchaseTime: new Date('2026-08-01T00:00:00Z'),
    expiryTime: null,
    cancelAtPeriodEnd: false,
    obfuscatedAccountId: 'opaque-account',
    basePlanId: null,
    linkedPurchaseToken: null,
    latestOrderId: 'test-order-1',
    quantity: 1
  };
  const mapping = {
    id: 2,
    productCode: 'example_notes',
    planCode: 'ai_credits_500',
    provider: 'google_play',
    priceVariantCode: 'default',
    providerProductId: 'ai_credits_500',
    providerPriceId: 'one_time:ai_credits_500',
    lookupKey: null,
    currency: 'usd',
    unitAmount: 499,
    active: true,
    metadata: {
      packageName: 'org.example.notes',
      productType: 'one_time',
      creditAmount: 500
    },
    lastSyncedAt: null,
    createdAt: '2026-08-01T00:00:00Z',
    updatedAt: '2026-08-01T00:00:00Z'
  };
  const tokens = {
    storeToken: sinon.stub().resolves(record),
    findByHash: sinon.stub().resolves(record),
    getOrCreateAccountLink: sinon.stub().resolves({ obfuscatedAccountId: 'opaque-account' }),
    runWithOperationLock: async (_hash: string, operation: () => Promise<unknown>) => operation(),
    tryAcquireOperationLock: sinon.stub().resolves(true),
    releaseOperationLock: sinon.stub().resolves(),
    markActivityReported: sinon.stub().resolves(),
    markFulfilled: sinon.stub().resolves(true),
    markFulfillmentFailed: sinon.stub().resolves(),
    clearReconciliationFailure: sinon.stub().resolves(),
    quarantine: sinon.stub().resolves(),
    bindVerified: sinon.stub().callsFake(async (input: any) =>
      tokenRecord({
        ...record,
        billingAccountId: input.billingAccountId,
        productCode: input.productCode,
        latestOrderIdHash: input.latestOrderIdHash,
        finalizationStatus: input.finalizationStatus
      })
    )
  };
  const testPurchases = testAuthorization();
  testPurchases.authorize.resolves({
    authorized: true,
    authorizationId: 4,
    consumptionId: 8,
    expiresAt: new Date('2026-12-01T00:00:00Z'),
    alreadyConsumed: false
  });
  const usage = {
    configuredPurchaseCreditAmount: sinon.stub().resolves(500),
    preparePurchaseCredits: sinon.stub().resolves({ amount: 500 }),
    grantPurchaseCredits: creditError
      ? sinon.stub().rejects(creditError)
      : sinon.stub().resolves({
          id: 401,
          productCode: 'example_notes',
          billingAccountId: 7,
          externalAccountId: 'user-1',
          meterCode: 'ai_credits',
          grantType: 'purchased_topup',
          sourceProvider: 'google_play',
          sourceType: 'purchase',
          sourceId: '81',
          originalAmount: 500,
          remainingAmount: 500,
          periodStart: null,
          periodEnd: null,
          expiresAt: null,
          status: 'active',
          metadata: {},
          createdAt: '2026-08-01T00:00:00Z',
          updatedAt: '2026-08-01T00:00:00Z'
        }),
    creditBalances: sinon.stub().resolves({ purchasedTopUpRemaining: 500, totalRemaining: 500 })
  };
  const purchases = {
    findByProviderSession: sinon.stub().resolves(recovery.existingPurchase ?? null),
    upsertCompleted: sinon.stub(),
    fulfillCheckout: creditError
      ? sinon.stub().rejects(creditError)
      : sinon
          .stub()
          .callsFake(async () => ({
            purchase: { id: 81, status: 'completed' },
            fulfilled: true,
            creditGrant: await usage.grantPurchaseCredits(),
            eventId: null
          }))
  };
  return {
    tokenHash,
    tokens,
    purchases,
    testPurchases,
    service: new GooglePlayPurchaseService(
      { findRow: sinon.stub().resolves(null), upsert: sinon.stub().resolves({ id: 7 }) } as any,
      { listActiveByProduct: sinon.stub().resolves([mapping]) } as any,
      tokens as any,
      { hash: sinon.stub().returns('f'.repeat(64)) } as any,
      { getPurchase: sinon.stub().resolves(snapshot) } as any,
      {} as any,
      {} as any,
      purchases as any,
      usage as any,
      { publish: sinon.stub().resolves() } as any,
      { append: sinon.stub().resolves() } as any,
      { enqueue: sinon.stub().resolves({}) } as any,
      testPurchases as any,
      options()
    )
  };
}

function tokenRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    purchaseTokenHash: 'a'.repeat(64),
    billingAccountId: null,
    productCode: null,
    packageName: 'org.example.notes',
    productId: 'personal_monthly',
    productType: 'subscription',
    providerEnvironment: 'production',
    basePlanId: null,
    linkedPurchaseTokenHash: null,
    latestOrderIdHash: null,
    purchaseState: 'unknown',
    rawProviderStatus: null,
    fulfillmentStatus: 'pending',
    fulfillmentErrorCode: null,
    acknowledgementState: 'not_required',
    consumptionState: 'not_required',
    finalizationStatus: 'not_required',
    finalizationAttempts: 0,
    finalizationErrorCode: null,
    reconciliationStatus: 'eligible',
    reconciliationAttempts: 0,
    nextReconciliationAt: null,
    reconciliationErrorCode: null,
    quarantinedAt: null,
    purchaseTime: null,
    expiryTime: null,
    cancelAtPeriodEnd: false,
    lastVerifiedAt: null,
    reportedRevision: 0,
    reportedState: null,
    voidedAt: null,
    ...overrides
  };
}

function options() {
  return {
    enabled: true,
    packageName: 'org.example.notes',
    reconciliation: { batchSize: 100, voidedLookbackHours: 72 }
  };
}

function subscriptionSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    providerEnvironment: 'production' as const,
    productId: 'personal_monthly',
    productType: 'subscription' as const,
    purchaseState: 'active' as const,
    rawProviderStatus: 'SUBSCRIPTION_STATE_ACTIVE',
    acknowledgementState: 'pending' as const,
    consumptionState: 'not_required' as const,
    purchaseTime: new Date('2026-08-01T00:00:00Z'),
    expiryTime: new Date('2026-09-01T00:00:00Z'),
    cancelAtPeriodEnd: false,
    obfuscatedAccountId: 'opaque-account',
    basePlanId: 'monthly',
    linkedPurchaseToken: null,
    latestOrderId: 'order-1',
    quantity: 1,
    ...overrides
  } as any;
}

function testAuthorization() {
  return {
    authorize: sinon.stub().resolves({
      authorized: true,
      authorizationId: null,
      consumptionId: null,
      expiresAt: null,
      alreadyConsumed: false
    }),
    finalize: sinon.stub().resolves()
  };
}
