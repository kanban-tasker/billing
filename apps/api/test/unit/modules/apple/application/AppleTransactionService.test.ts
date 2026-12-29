import { expect } from 'chai';
import sinon from 'sinon';
import { HttpError } from '../../../../../src/http/errors.js';
import { AppleTransactionService } from '../../../../../src/modules/apple/application/AppleTransactionService.js';

const loggerStub = () => ({ debug: sinon.stub(), info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() });

function lifecycleRepository(overrides: Partial<{
  status: string;
  subscriptionEntitled: boolean;
  stale: boolean;
  activated: boolean;
  activationEventId: string | null;
}> = {}) {
  const result = (input: any) => ({status:input.subscription.status,
    subscriptionEntitled:['active','trialing'].includes(input.subscription.status),stale:false,
    activated:['active','trialing'].includes(input.subscription.status),activationEventId:null,...overrides});
  return {
    fulfillSubscription: sinon.stub().callsFake(async (_chain: any,_account: number,input: any)=>result(input.lifecycle)),
    applyLifecycleTransition: sinon.stub().callsFake(async (input: any) => ({
      status: input.subscription.status,
      subscriptionEntitled: input.subscription.status === 'active' || input.subscription.status === 'trialing',
      stale: false,
      activated: input.subscription.status === 'active' || input.subscription.status === 'trialing',
      activationEventId: null,
      ...overrides
    })),
    upsertFromProvider: sinon.stub().resolves(),
    findByProvider: sinon.stub().resolves({ id: 73, billingAccountId: 42 })
  };
}

const productEventsStub = () => ({ publish: sinon.stub().resolves(), wakeDelivery: sinon.stub().resolves() });

const reviewSecurityStubs = (fulfillSubscription = sinon.stub()) => ([
  {
    authorize: sinon.stub().resolves({
      authorized: true,
      authorizationId: null,
      consumptionId: null,
      expiresAt: null,
      alreadyConsumed: false
    }),
    finalize: sinon.stub().resolves()
  } as any,
  { findAppleAccountByToken: sinon.stub().resolves(undefined) } as any,
  { apple: { verificationMode: 'dual', bundleId: 'org.example.notes' }, testPurchaseAuthorizationMode: 'enforce' } as any,
  { fulfillSubscription, revokeMissedPeriod: sinon.stub().resolves(), cutover: sinon.stub().resolves(undefined), recordDelivery: sinon.stub().resolves() } as any
] as const);

describe('AppleTransactionService', () => {
  describe('verify', () => {
    it('verifies StoreKit subscription transactions and mirrors them through Billing state', async () => {
      const provider = {
        verifySignedTransaction: sinon.stub().resolves({
          signedTransactionInfo: 'signed-tx',
          providerEnvironment: 'sandbox',
          transaction: {
            transactionId: '2000001',
            originalTransactionId: '1000001',
            productId: 'org.example.notes.pro.monthly',
            bundleId: 'org.example.notes',
            type: 'Auto-Renewable Subscription',
            purchaseDate: Date.now() - 1000,
            expiresDate: Date.now() + 3600_000
          }
        })
      };
      const subscriptions = lifecycleRepository();
      const reviewSecurity = reviewSecurityStubs(subscriptions.fulfillSubscription);
      const service = new AppleTransactionService(
        { upsert: sinon.stub().resolves({ id: 42 }) } as any,
        { findActiveByProviderPrice: sinon.stub().resolves({ productCode: 'example_notes', planCode: 'pro_monthly' }) } as any,
        subscriptions as any,
        { findByProviderSession: sinon.stub().resolves(null), upsertCompleted: sinon.stub(), applyLifecycleEvent: sinon.stub() } as any,
        { list: sinon.stub().resolves([]) } as any,
        { replaceForPurchase: sinon.stub().resolves([]), markForPurchase: sinon.stub().resolves() } as any,
        { getProvider: sinon.stub().returns(provider) } as any,
        { append: sinon.stub().resolves({}) } as any,
        { preparePurchaseCredits: sinon.stub().resolves(null), grantPurchaseCredits: sinon.stub().resolves(), prepareSubscriptionCredits: sinon.stub().resolves(null), grantSubscriptionCredits: sinon.stub().resolves() } as any,
        productEventsStub() as any,
        loggerStub() as any,
        ...reviewSecurity
      );

      const result = await service.verify('example_notes', {
        accountId: 'notesx-user-1',
        accountType: 'user',
        signedTransactionInfo: 'signed-tx'
      });

      expect(result).to.include({
        provider: 'apple',
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        status: 'active',
        fulfilled: true,
        subscriptionId: '1000001',
        subscriptionEntitled: true
      });
      expect(subscriptions.fulfillSubscription.calledOnce).to.equal(true);
      expect(reviewSecurity[0].finalize.notCalled).to.equal(true);
      expect(subscriptions.fulfillSubscription.firstCall.args[2]).include({transaction:'2000001',
        product:'org.example.notes.pro.monthly'});
    });

    it('returns subscriptionEntitled false and emits no activation for an expired subscription transaction', async () => {
      const provider = {
        verifySignedTransaction: sinon.stub().resolves({
          signedTransactionInfo: 'signed-expired-tx',
          transaction: {
            transactionId: '2000002',
            originalTransactionId: '1000002',
            productId: 'org.example.notes.pro.monthly',
            bundleId: 'org.example.notes',
            type: 'Auto-Renewable Subscription',
            purchaseDate: Date.now() - 7_200_000,
            expiresDate: Date.now() - 3_600_000
          }
        })
      };
      const subscriptions = lifecycleRepository({
        status: 'expired',
        subscriptionEntitled: false,
        activated: false,
        activationEventId: null
      });
      const productEvents = productEventsStub();
      const usage = {
        grantPurchaseCredits: sinon.stub().resolves(),
        prepareSubscriptionCredits: sinon.stub().resolves(null), grantSubscriptionCredits: sinon.stub().resolves()
      };
      const service = new AppleTransactionService(
        { upsert: sinon.stub().resolves({ id: 42 }) } as any,
        { findActiveByProviderPrice: sinon.stub().resolves({ productCode: 'example_notes', planCode: 'pro_monthly' }) } as any,
        subscriptions as any,
        { findByProviderSession: sinon.stub().resolves(null), upsertCompleted: sinon.stub(), applyLifecycleEvent: sinon.stub() } as any,
        { list: sinon.stub().resolves([]) } as any,
        { replaceForPurchase: sinon.stub().resolves([]), markForPurchase: sinon.stub().resolves() } as any,
        { getProvider: sinon.stub().returns(provider) } as any,
        { append: sinon.stub().resolves({}) } as any,
        usage as any,
        productEvents as any,
        loggerStub() as any,
        ...reviewSecurityStubs(subscriptions.fulfillSubscription)
      );

      const result = await service.verify('example_notes', {
        accountId: 'notesx-user-1',
        accountType: 'user',
        signedTransactionInfo: 'signed-expired-tx'
      });

      expect(result).to.include({ status: 'expired', fulfilled: true, subscriptionEntitled: false });
      expect(usage.grantSubscriptionCredits.notCalled).to.equal(true);
      expect(productEvents.wakeDelivery.notCalled).to.equal(true);
    });

    it('mirrors Apple renewal info for cancellation and scheduled plan changes', async () => {
      const expiresDate = Date.now() + 3600_000;
      const provider = {
        verifySignedTransaction: sinon.stub().resolves({
          signedTransactionInfo: 'signed-tx',
          transaction: {
            transactionId: '2000004',
            originalTransactionId: '1000004',
            productId: 'org.example.notes.pro.monthly',
            bundleId: 'org.example.notes',
            type: 'Auto-Renewable Subscription',
            purchaseDate: Date.now() - 1000,
            expiresDate
          }
        }),
        verifySignedRenewalInfo: sinon.stub().resolves({
          originalTransactionId: '1000004',
          productId: 'org.example.notes.pro.monthly',
          autoRenewProductId: 'org.example.notes.pro.yearly',
          autoRenewStatus: 0
        })
      };
      const findActiveByProviderPrice = sinon.stub();
      findActiveByProviderPrice
        .withArgs('apple', 'org.example.notes.pro.monthly')
        .resolves({ productCode: 'example_notes', planCode: 'pro_monthly' });
      findActiveByProviderPrice
        .withArgs('apple', 'org.example.notes.pro.yearly')
        .resolves({ productCode: 'example_notes', planCode: 'pro_yearly' });
      const mappings = { findActiveByProviderPrice };
      const subscriptions = lifecycleRepository();
      subscriptions.findByProvider.resolves({ id: 73, billingAccountId: 42 });
      const service = new AppleTransactionService(
        { upsert: sinon.stub().resolves({ id: 42 }) } as any,
        mappings as any,
        subscriptions as any,
        { findByProviderSession: sinon.stub().resolves(null), upsertCompleted: sinon.stub(), applyLifecycleEvent: sinon.stub() } as any,
        { list: sinon.stub().resolves([]) } as any,
        { replaceForPurchase: sinon.stub().resolves([]), markForPurchase: sinon.stub().resolves() } as any,
        { getProvider: sinon.stub().returns(provider) } as any,
        { append: sinon.stub().resolves({}) } as any,
        { preparePurchaseCredits: sinon.stub().resolves(null), grantPurchaseCredits: sinon.stub().resolves(), prepareSubscriptionCredits: sinon.stub().resolves(null), grantSubscriptionCredits: sinon.stub().resolves() } as any,
        productEventsStub() as any,
        loggerStub() as any,
        ...reviewSecurityStubs(subscriptions.fulfillSubscription)
      );

      await service.processNotification({
        notificationType: 'DID_CHANGE_RENEWAL_PREF',
        data: {
          environment: 'Sandbox',
          signedTransactionInfo: 'signed-tx',
          signedRenewalInfo: 'signed-renewal'
        }
      } as any);

      expect(subscriptions.fulfillSubscription.firstCall.args[2].lifecycle.subscription).to.include({
        status: 'active',
        cancelAtPeriodEnd: true,
        planCode: 'pro_monthly'
      });
      expect(subscriptions.fulfillSubscription.firstCall.args[2].lifecycle.subscription.metadata).to.include({
        pendingPlanCode: 'pro_yearly',
        pendingProductId: 'org.example.notes.pro.yearly',
        pendingEffectiveDate: new Date(expiresDate).toISOString()
      });
    });

    it('marks an expired Apple subscription notification as canceled and does not grant renewal credits', async () => {
      const expiresDate = Date.now() - 60_000;
      const provider = {
        verifySignedTransaction: sinon.stub().resolves({
          signedTransactionInfo: 'signed-expired-tx',
          transaction: {
            transactionId: '2000005',
            originalTransactionId: '1000005',
            productId: 'org.example.notes.pro.monthly',
            bundleId: 'org.example.notes',
            type: 'Auto-Renewable Subscription',
            purchaseDate: Date.now() - 3600_000,
            expiresDate
          }
        }),
        verifySignedRenewalInfo: sinon.stub().resolves({
          originalTransactionId: '1000005',
          productId: 'org.example.notes.pro.monthly',
          autoRenewStatus: 0
        })
      };
      const subscriptions = lifecycleRepository({
        status: 'canceled',
        subscriptionEntitled: false,
        activated: false
      });
      subscriptions.findByProvider.resolves({ id: 73, billingAccountId: 42 });
      const usage = {
        grantPurchaseCredits: sinon.stub().resolves(),
        prepareSubscriptionCredits: sinon.stub().resolves(null), grantSubscriptionCredits: sinon.stub().resolves()
      };
      const service = new AppleTransactionService(
        { upsert: sinon.stub().resolves({ id: 42 }) } as any,
        { findActiveByProviderPrice: sinon.stub().resolves({ productCode: 'example_notes', planCode: 'pro_monthly' }) } as any,
        subscriptions as any,
        { findByProviderSession: sinon.stub().resolves(null), upsertCompleted: sinon.stub(), applyLifecycleEvent: sinon.stub() } as any,
        { list: sinon.stub().resolves([]) } as any,
        { replaceForPurchase: sinon.stub().resolves([]), markForPurchase: sinon.stub().resolves() } as any,
        { getProvider: sinon.stub().returns(provider) } as any,
        { append: sinon.stub().resolves({}) } as any,
        usage as any,
        productEventsStub() as any,
        loggerStub() as any,
        ...reviewSecurityStubs(subscriptions.fulfillSubscription)
      );

      const result = await service.processNotification({
        notificationType: 'EXPIRED',
        subtype: 'VOLUNTARY',
        notificationUUID: 'expired-notification-1',
        data: {
          environment: 'Sandbox',
          signedTransactionInfo: 'signed-expired-tx',
          signedRenewalInfo: 'signed-renewal'
        }
      } as any);

      expect(result).to.deep.equal({ outcome: 'canceled_mirrored' });
      expect(subscriptions.fulfillSubscription.firstCall.args[2].lifecycle.subscription).to.include({
        provider: 'apple',
        providerSubscriptionId: '1000005',
        billingAccountId: 42,
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        status: 'canceled',
        cancelAtPeriodEnd: true,
        rawProviderStatus: 'canceled'
      });
      expect(subscriptions.fulfillSubscription.firstCall.args[2].lifecycle.subscription.currentPeriodEnd.toISOString()).to.equal(new Date(expiresDate).toISOString());
      expect(usage.grantSubscriptionCredits.notCalled).to.equal(true);
    });

    it('does not let an older Apple transaction downgrade a newer subscription period', async () => {
      const staleExpiresDate = Date.now() - 60_000;
      const provider = {
        verifySignedTransaction: sinon.stub().resolves({
          signedTransactionInfo: 'signed-stale-tx',
          transaction: {
            transactionId: '2000006',
            originalTransactionId: '1000006',
            productId: 'org.example.notes.pro.monthly',
            bundleId: 'org.example.notes',
            type: 'Auto-Renewable Subscription',
            purchaseDate: Date.now() - 3600_000,
            expiresDate: staleExpiresDate
          }
        })
      };
      const subscriptions = lifecycleRepository({
        status: 'active',
        subscriptionEntitled: true,
        stale: true,
        activated: false
      });
      const usage = {
        grantPurchaseCredits: sinon.stub().resolves(),
        prepareSubscriptionCredits: sinon.stub().resolves(null), grantSubscriptionCredits: sinon.stub().resolves()
      };
      const service = new AppleTransactionService(
        { upsert: sinon.stub().resolves({ id: 42 }) } as any,
        { findActiveByProviderPrice: sinon.stub().resolves({ productCode: 'example_notes', planCode: 'pro_monthly' }) } as any,
        subscriptions as any,
        { findByProviderSession: sinon.stub().resolves(null), upsertCompleted: sinon.stub(), applyLifecycleEvent: sinon.stub() } as any,
        { list: sinon.stub().resolves([]) } as any,
        { replaceForPurchase: sinon.stub().resolves([]), markForPurchase: sinon.stub().resolves() } as any,
        { getProvider: sinon.stub().returns(provider) } as any,
        { append: sinon.stub().resolves({}) } as any,
        usage as any,
        productEventsStub() as any,
        loggerStub() as any,
        ...reviewSecurityStubs(subscriptions.fulfillSubscription)
      );

      const result = await service.verify('example_notes', {
        accountId: 'notesx-user-1',
        accountType: 'user',
        signedTransactionInfo: 'signed-stale-tx'
      });

      expect(result).to.include({
        provider: 'apple',
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        status: 'active',
        fulfilled: true,
        subscriptionId: '1000006',
        subscriptionEntitled: true
      });
      expect(subscriptions.fulfillSubscription.calledOnce).to.equal(true);
      expect(usage.grantSubscriptionCredits.notCalled).to.equal(true);
    });

    it('rejects Apple transactions without an active provider mapping', async () => {
      const provider = {
        verifySignedTransaction: sinon.stub().resolves({
          signedTransactionInfo: 'signed-tx',
          transaction: {
            transactionId: '2000002',
            originalTransactionId: '1000002',
            productId: 'org.example.notes.pro.unknown',
            type: 'Auto-Renewable Subscription'
          }
        })
      };
      const service = new AppleTransactionService(
        { upsert: sinon.stub() } as any,
        { findActiveByProviderPrice: sinon.stub().resolves(null) } as any,
        { upsertFromProvider: sinon.stub(), findByProvider: sinon.stub() } as any,
        { findByProviderSession: sinon.stub(), upsertCompleted: sinon.stub(), applyLifecycleEvent: sinon.stub() } as any,
        { list: sinon.stub() } as any,
        { replaceForPurchase: sinon.stub(), markForPurchase: sinon.stub() } as any,
        { getProvider: sinon.stub().returns(provider) } as any,
        { append: sinon.stub() } as any,
        { preparePurchaseCredits: sinon.stub().resolves(null), grantPurchaseCredits: sinon.stub().resolves(), prepareSubscriptionCredits: sinon.stub().resolves(null), grantSubscriptionCredits: sinon.stub().resolves() } as any,
        { publish: sinon.stub().resolves() } as any,
        loggerStub() as any,
        ...reviewSecurityStubs()
      );

      try {
        await service.verify('example_notes', { accountId: 'user-1', accountType: 'user', signedTransactionInfo: 'signed-tx' });
        throw new Error('Expected Apple verification to fail.');
      } catch (error) {
        expect(error).to.be.instanceOf(HttpError);
        expect((error as HttpError).status).to.equal(404);
        expect((error as HttpError).detail).to.contain('No active Apple provider mapping');
      }
    });

    it('rejects Apple transactions that belong to another product identity', async () => {
      const provider = {
        verifySignedTransaction: sinon.stub().resolves({
          signedTransactionInfo: 'signed-tx',
          transaction: {
            transactionId: '2000003',
            originalTransactionId: '1000003',
            productId: 'org.example.notes.pro.monthly',
            type: 'Auto-Renewable Subscription'
          }
        })
      };
      const service = new AppleTransactionService(
        { upsert: sinon.stub() } as any,
        { findActiveByProviderPrice: sinon.stub().resolves({ productCode: 'other_product', planCode: 'pro_monthly' }) } as any,
        { upsertFromProvider: sinon.stub(), findByProvider: sinon.stub() } as any,
        { findByProviderSession: sinon.stub(), upsertCompleted: sinon.stub(), applyLifecycleEvent: sinon.stub() } as any,
        { list: sinon.stub() } as any,
        { replaceForPurchase: sinon.stub(), markForPurchase: sinon.stub() } as any,
        { getProvider: sinon.stub().returns(provider) } as any,
        { append: sinon.stub() } as any,
        { preparePurchaseCredits: sinon.stub().resolves(null), grantPurchaseCredits: sinon.stub().resolves(), prepareSubscriptionCredits: sinon.stub().resolves(null), grantSubscriptionCredits: sinon.stub().resolves() } as any,
        { publish: sinon.stub().resolves() } as any,
        loggerStub() as any,
        ...reviewSecurityStubs()
      );

      try {
        await service.verify('example_notes', { accountId: 'user-1', accountType: 'user', signedTransactionInfo: 'signed-tx' });
        throw new Error('Expected Apple verification to fail.');
      } catch (error) {
        expect(error).to.be.instanceOf(HttpError);
        expect((error as HttpError).status).to.equal(400);
        expect((error as HttpError).detail).to.contain('authenticated service identity');
      }
    });

    it('normalizes signed Apple transaction verifier failures to a bad request', async () => {
      const provider = {
        verifySignedTransaction: sinon.stub().rejects(new Error('certificate environment mismatch')),
        getTransaction: sinon.stub().resolves({ transaction: { transactionId: 'unsafe-fallback' } })
      };
      const service = new AppleTransactionService(
        { upsert: sinon.stub() } as any,
        { findActiveByProviderPrice: sinon.stub() } as any,
        { upsertFromProvider: sinon.stub(), findByProvider: sinon.stub() } as any,
        { findByProviderSession: sinon.stub(), upsertCompleted: sinon.stub(), applyLifecycleEvent: sinon.stub() } as any,
        { list: sinon.stub() } as any,
        { replaceForPurchase: sinon.stub(), markForPurchase: sinon.stub() } as any,
        { getProvider: sinon.stub().returns(provider) } as any,
        { append: sinon.stub() } as any,
        { preparePurchaseCredits: sinon.stub().resolves(null), grantPurchaseCredits: sinon.stub().resolves(), prepareSubscriptionCredits: sinon.stub().resolves(null), grantSubscriptionCredits: sinon.stub().resolves() } as any,
        { publish: sinon.stub().resolves() } as any,
        loggerStub() as any,
        ...reviewSecurityStubs()
      );

      try {
        await service.verify('example_notes', {
          accountId: 'user-1',
          accountType: 'user',
          signedTransactionInfo: 'signed-tx',
          transactionId: 'caller-supplied-fallback'
        });
        throw new Error('Expected Apple verification to fail.');
      } catch (error) {
        expect(error).to.be.instanceOf(HttpError);
        expect((error as HttpError).status).to.equal(400);
        expect((error as HttpError).detail).to.contain('Apple transaction could not be verified');
        expect(provider.getTransaction.called).to.equal(false);
      }
    });

    for (const refunded of [false, true]) it('uses transactional Apple fulfillment; refunded=' + refunded, async () => {
      const provider = {
        verifySignedTransaction: sinon.stub().resolves({
          signedTransactionInfo: 'signed-tx',
          transaction: {
            transactionId: '3000001',
            originalTransactionId: '3000001',
            productId: 'org.example.notes.premium_themes_pack',
            bundleId: 'org.example.notes',
            type: 'Non-Consumable',
            currency: 'USD',
            price: 4990
          }
        })
      };
      const purchases = { findByProviderSession: sinon.stub().resolves(null), fulfillCheckout: sinon.stub().resolves({ purchase: { id: 88, status: refunded ? 'refunded' : 'completed' }, fulfilled: !refunded, creditGrant: null, eventId: null }), applyLifecycleEvent: sinon.stub() };
      const entitlements = { list: sinon.stub().resolves([{ featureKey: 'premium_themes', value: { type: 'boolean', value: true } }]) };
      const grants = { replaceForPurchase: sinon.stub().resolves([]), markForPurchase: sinon.stub().resolves() };
      const service = new AppleTransactionService(
        { upsert: sinon.stub().resolves({ id: 42 }) } as any,
        { findActiveByProviderPrice: sinon.stub().resolves({ productCode: 'example_notes', planCode: 'premium_themes_pack' }) } as any,
        { upsertFromProvider: sinon.stub().resolves(), findByProvider: sinon.stub().resolves(null) } as any,
        purchases as any,
        entitlements as any,
        grants as any,
        { getProvider: sinon.stub().returns(provider) } as any,
        { append: sinon.stub().resolves({}) } as any,
        { preparePurchaseCredits: sinon.stub().resolves(null), grantPurchaseCredits: sinon.stub().resolves(), prepareSubscriptionCredits: sinon.stub().resolves(null), grantSubscriptionCredits: sinon.stub().resolves() } as any,
        { publish: sinon.stub().resolves() } as any,
        loggerStub() as any,
        ...reviewSecurityStubs()
      );

      const result = await service.verify('example_notes', {
        accountId: 'notesx-user-1',
        accountType: 'user',
        signedTransactionInfo: 'signed-tx'
      });

      expect(result).to.include({ status: refunded ? 'refunded' : 'completed', purchaseId: 88, fulfilled: !refunded });
      expect(purchases.fulfillCheckout.firstCall.args[0].purchase).to.include({
        provider: 'apple',
        providerCheckoutSessionId: '3000001',
        providerChargeId: '3000001',
        amount: 499
      });
      expect(purchases.fulfillCheckout.firstCall.args[0].entitlements).to.have.length(1);
      expect(grants.replaceForPurchase.notCalled).to.equal(true);
    });

    it('returns a credit grant summary for fulfilled Apple consumable AI credit packs', async () => {
      const provider = {
        verifySignedTransaction: sinon.stub().resolves({
          signedTransactionInfo: 'signed-tx',
          providerEnvironment: 'sandbox',
          transaction: {
            transactionId: '4000001',
            originalTransactionId: '4000001',
            productId: 'org.example.notes.ai_credits_500',
            bundleId: 'org.example.notes',
            type: 'Consumable',
            currency: 'USD',
            price: 4990
          }
        })
      };
      const purchases = { findByProviderSession: sinon.stub().resolves(null), fulfillCheckout: sinon.stub(), applyLifecycleEvent: sinon.stub() };
      const entitlements = { list: sinon.stub().resolves([]) };
      const grants = { replaceForPurchase: sinon.stub().resolves([]), markForPurchase: sinon.stub().resolves() };
      const usage = {
        preparePurchaseCredits: sinon.stub().resolves({ amount: 500 }),
        grantPurchaseCredits: sinon.stub().resolves({
          id: 401,
          productCode: 'example_notes',
          billingAccountId: 42,
          externalAccountId: 'notesx-user-1',
          meterCode: 'ai_credits',
          grantType: 'purchased_topup',
          sourceProvider: 'apple',
          sourceType: 'purchase',
          sourceId: '89',
          originalAmount: 500,
          remainingAmount: 500,
          periodStart: null,
          periodEnd: null,
          expiresAt: null,
          status: 'active',
          metadata: {},
          createdAt: '2026-06-27T17:00:00.000Z',
          updatedAt: '2026-06-27T17:00:00.000Z'
        }),
        creditBalances: sinon.stub().resolves({
          purchasedTopUpRemaining: 4000,
          totalRemaining: 4250
        }),
        prepareSubscriptionCredits: sinon.stub().resolves(null), grantSubscriptionCredits: sinon.stub().resolves()
      };
      purchases.fulfillCheckout.resolves({ purchase: { id: 89, status: 'completed' }, fulfilled: true,
        creditGrant: await usage.grantPurchaseCredits(), eventId: 'native-event' });
      usage.grantPurchaseCredits.resetHistory();
      const productEvents = { publish: sinon.stub().resolves(), wakeDelivery: sinon.stub().resolves() };
      const reviewSecurity = reviewSecurityStubs();
      const service = new AppleTransactionService(
        { upsert: sinon.stub().resolves({ id: 42 }) } as any,
        { findActiveByProviderPrice: sinon.stub().resolves({ productCode: 'example_notes', planCode: 'ai_credits_500' }) } as any,
        { upsertFromProvider: sinon.stub().resolves(), findByProvider: sinon.stub().resolves(null) } as any,
        purchases as any,
        entitlements as any,
        grants as any,
        { getProvider: sinon.stub().returns(provider) } as any,
        { append: sinon.stub().resolves({}) } as any,
        usage as any,
        productEvents as any,
        loggerStub() as any,
        ...reviewSecurity
      );

      const result = await service.verify('example_notes', {
        accountId: 'notesx-user-1',
        accountType: 'user',
        signedTransactionInfo: 'signed-tx'
      });

      expect(result).to.include({ status: 'completed', purchaseId: 89, fulfilled: true });
      expect(result.subscriptionEntitled).to.equal(null);
      expect(grants.replaceForPurchase.called).to.equal(false);
      expect(usage.preparePurchaseCredits.calledWithMatch({ planCode: 'ai_credits_500' })).to.equal(true);
      expect(usage.grantPurchaseCredits.notCalled).to.equal(true);
      expect(reviewSecurity[0].finalize.calledWithMatch({
        fulfillment: {
          kind: 'purchase',
          internalId: 89,
          providerResourceId: '4000001'
        }
      })).to.equal(true);
      expect(result.creditGrant).to.deep.include({
        id: 401,
        productCode: 'example_notes',
        planCode: 'ai_credits_500',
        meterCode: 'ai_credits',
        grantType: 'purchased_topup',
        creditsGranted: 500,
        creditsRemaining: 500,
        sourceProvider: 'apple',
        sourceType: 'purchase',
        sourceId: '89',
        createdAt: '2026-06-27T17:00:00.000Z'
      });
      expect(productEvents.wakeDelivery.calledOnceWithExactly('native-event')).to.equal(true);
      expect(productEvents.publish.notCalled).to.equal(true);
    });

    it('does not finalize a test consumption when Apple credit fulfillment fails', async () => {
      const provider = {
        verifySignedTransaction: sinon.stub().resolves({
          signedTransactionInfo: 'signed-tx',
          providerEnvironment: 'sandbox',
          transaction: {
            transactionId: '4000002',
            originalTransactionId: '4000002',
            productId: 'org.example.notes.ai_credits_500',
            bundleId: 'org.example.notes',
            type: 'Consumable'
          }
        })
      };
      const reviewSecurity = reviewSecurityStubs();
      const service = new AppleTransactionService(
        { upsert: sinon.stub().resolves({ id: 42 }) } as any,
        { findActiveByProviderPrice: sinon.stub().resolves({ productCode: 'example_notes', planCode: 'ai_credits_500' }) } as any,
        lifecycleRepository() as any,
        { fulfillCheckout: sinon.stub().rejects(new Error('credit fulfillment failed')) } as any,
        { list: sinon.stub().resolves([]) } as any,
        { replaceForPurchase: sinon.stub().resolves([]) } as any,
        { getProvider: sinon.stub().returns(provider) } as any,
        { append: sinon.stub().resolves({}) } as any,
        { preparePurchaseCredits: sinon.stub().resolves({ amount: 500 }) } as any,
        productEventsStub() as any,
        loggerStub() as any,
        ...reviewSecurity
      );

      let thrown: unknown;
      try {
        await service.verify('example_notes', {
          accountId: 'notesx-user-1',
          accountType: 'user',
          signedTransactionInfo: 'signed-tx'
        });
      } catch (error) {
        thrown = error;
      }

      expect((thrown as Error).message).to.equal('credit fulfillment failed');
      expect(reviewSecurity[0].finalize.notCalled).to.equal(true);
    });
  });
});
