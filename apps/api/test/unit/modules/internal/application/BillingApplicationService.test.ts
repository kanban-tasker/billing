import { expect } from 'chai';
import sinon from 'sinon';
import { BillingApplicationService } from '../../../../../src/modules/internal/application/BillingApplicationService.js';

describe('BillingApplicationService', () => {
  function createSubject() {
    const plans = {
      listPublic: sinon.stub().resolves([
        {
          id: 1,
          productCode: 'example_notes',
          planCode: 'ai_credits_500',
          displayName: '500 AI Credits',
          description: null,
          billingInterval: 'one_time',
          purchaseEntitlementPolicy: 'manual_review',
          disputeEntitlementPolicy: 'manual_review',
          public: true,
          sortOrder: 50,
          enabled: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ])
    };
    const mappings = {
      listActiveByProduct: sinon.stub().resolves([
        {
          planCode: 'ai_credits_500',
          provider: 'stripe',
          priceVariantCode: 'default',
          currency: 'usd',
          unitAmount: 399
        }
      ])
    };
    const entitlements = {
      list: sinon.stub().resolves([
        {
          featureKey: 'usage.ai_credits.topup',
          value: { type: 'number', value: 500 }
        }
      ])
    };
    const accounts = {
      find: sinon.stub().resolves({
        id: 42,
        productCode: 'example_notes',
        externalAccountId: '123',
        email: 'billing@example.com',
        displayName: 'Billing Contact'
      }),
      upsert: sinon.stub().resolves({
        id: 42,
        productCode: 'example_notes',
        externalAccountId: '123',
        email: 'billing@example.com',
        displayName: 'Billing Contact'
      }),
      markDeletedAndAnonymize: sinon.stub().resolves()
    };
    const subscriptions = {
      listForAccount: sinon.stub().resolves([]),
      cancelActiveForAccount: sinon.stub().resolves(),
      applyLifecycleTransition: sinon.stub().resolves({
        status: 'active',
        subscriptionEntitled: true,
        stale: false,
        activated: true,
        activationEventId: 'event-1'
      })
    };
    const usage = {
      grantSubscriptionCredits: sinon.stub().resolves()
    };
    const internalBilling = {
      listProviderCustomers: sinon.stub().resolves([])
    };
    const stripeProvider = {
      updateCustomerContact: sinon.stub().resolves(),
      cancelSubscription: sinon.stub().resolves({
        provider: 'stripe',
        providerSubscriptionId: 'sub_123',
        status: 'canceled'
      })
    };
    const providers = {
      isEnabled: sinon.stub().returns(true),
      getProvider: sinon.stub().returns(stripeProvider)
    };
    const timeline = {
      append: sinon.stub().resolves()
    };
    const productEvents = {
      wakeDelivery: sinon.stub().resolves()
    };
    const reviewAccess = {
      revokeAllForAccount: sinon.stub().resolves()
    };

    const deletion = { deleteAccount: sinon.stub() };
    const products = { findByCode: sinon.stub().resolves({ enabled: true, defaultProvider: 'stripe' }) };

    const subject = new BillingApplicationService(
      plans as any,
      mappings as any,
      entitlements as any,
      subscriptions as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      usage as any,
      accounts as any,
      internalBilling as any,
      providers as any,
      timeline as any,
      productEvents as any,
      reviewAccess as any,
      products as any,
      deletion as any
    );

    return {
      subject,
      plans,
      mappings,
      entitlements,
      accounts,
      subscriptions,
      usage,
      internalBilling,
      providers,
      stripeProvider,
      timeline,
      productEvents,
      reviewAccess,
      products,
      deletion
    };
  }

  describe('listPlans', () => {
    const common = { planCode: 'ai_credits_500', priceVariantCode: 'default', currency: 'usd' };
    const native = { ...common, provider: 'apple', unitAmount: 699 };
    const stripe = { ...common, provider: 'stripe', unitAmount: 599 };
    const paypal = { ...common, provider: 'paypal', unitAmount: 499 };

    it('advertises the enabled hosted price even when the native mapping was listed first', async () => {
      const ctx = createSubject();
      ctx.mappings.listActiveByProduct.resolves([native, { ...stripe, currency: 'cad' }, stripe]);
      expect((await ctx.subject.listPlans('example_notes')).plans[0])
        .to.include({ currency: 'usd', unitAmount: 599, checkoutAvailable: true, checkoutProvider: 'stripe' });
      ctx.providers.isEnabled.withArgs('stripe').returns(false);
      expect((await ctx.subject.listPlans('example_notes')).plans[0])
        .to.include({ currency: 'usd', unitAmount: 699, checkoutAvailable: false, checkoutProvider: null });
      sinon.assert.calledTwice(ctx.products.findByCode);
    });

    it('matches the product default when both hosted providers offer a default USD price', async () => {
      const ctx = createSubject();
      ctx.mappings.listActiveByProduct.resolves([native, stripe, paypal]);
      ctx.products.findByCode.resolves({ enabled: true, defaultProvider: 'paypal' });
      expect((await ctx.subject.listPlans('example_notes')).plans[0])
        .to.include({ currency: 'usd', unitAmount: 499, checkoutAvailable: true, checkoutProvider: 'paypal' });
      sinon.assert.calledOnceWithExactly(ctx.products.findByCode, 'example_notes');
    });

    for (const provider of ['stripe', 'paypal']) it(provider + ' checkout availability follows the enabled flag', async () => {
      const ctx = createSubject();
      ctx.products.findByCode.resolves({ enabled: true, defaultProvider: provider });
      ctx.mappings.listActiveByProduct.resolves([{ ...common, provider, unitAmount: 500 }]);
      expect((await ctx.subject.listPlans('example_notes')).plans[0]).to.include({ checkoutAvailable: true, checkoutProvider: provider });
      ctx.providers.isEnabled.returns(false);
      expect((await ctx.subject.listPlans('example_notes')).plans[0]).to.include({ checkoutAvailable: false, checkoutProvider: null });
    });

    it('requires a positive amount for a PayPal one-time order without falling back to Stripe', async () => {
      const ctx = createSubject();
      ctx.products.findByCode.resolves({ enabled: true, defaultProvider: 'paypal' });
      for (const unitAmount of [undefined, null, 0, -1]) {
        ctx.mappings.listActiveByProduct.resolves([{ ...paypal, unitAmount }, stripe]);
        expect((await ctx.subject.listPlans('example_notes')).plans[0])
          .to.include({ checkoutAvailable: false, checkoutProvider: null, unitAmount: null });
      }
      ctx.mappings.listActiveByProduct.resolves([{ ...paypal, unitAmount: 1 }, stripe]);
      expect((await ctx.subject.listPlans('example_notes')).plans[0])
        .to.include({ checkoutAvailable: true, checkoutProvider: 'paypal', unitAmount: 1 });
    });

    it('preserves provider price IDs for Stripe payments and PayPal subscriptions without a local amount', async () => {
      const ctx = createSubject();
      const [plan] = await ctx.plans.listPublic();
      for (const [provider, billingInterval] of [['stripe', 'one_time'], ['stripe', 'month'], ['paypal', 'month']]) {
        ctx.products.findByCode.resolves({ enabled: true, defaultProvider: provider });
        ctx.plans.listPublic.resolves([{ ...plan, billingInterval }]);
        ctx.mappings.listActiveByProduct.resolves([{ ...common, provider, providerPriceId: 'price_example', unitAmount: null }]);
        expect((await ctx.subject.listPlans('example_notes')).plans[0])
          .to.include({ checkoutAvailable: true, checkoutProvider: provider, unitAmount: null });
      }
    });

    it('checks each plan against the same product default even with one hosted provider per plan', async () => {
      const ctx = createSubject();
      const [plan] = await ctx.plans.listPublic();
      ctx.plans.listPublic.resolves([plan, { ...plan, planCode: 'extra' }]);
      ctx.mappings.listActiveByProduct.resolves([stripe, { ...paypal, planCode: 'extra' }]);
      const unavailable = { checkoutAvailable: false, checkoutProvider: null, currency: null, unitAmount: null };
      const first = await ctx.subject.listPlans('example_notes');
      expect(first.plans[0]).to.include({ checkoutAvailable: true, checkoutProvider: 'stripe', unitAmount: 599 });
      expect(first.plans[1]).to.include(unavailable);
      sinon.assert.calledOnceWithExactly(ctx.products.findByCode, 'example_notes');
      ctx.products.findByCode.resolves({ enabled: true, defaultProvider: 'paypal' });
      const second = await ctx.subject.listPlans('example_notes');
      expect(second.plans[0]).to.include(unavailable);
      expect(second.plans[1]).to.include({ checkoutAvailable: true, checkoutProvider: 'paypal', unitAmount: 499 });
    });

    it('never substitutes a different hosted provider for a missing, native or disabled default', async () => {
      const ctx = createSubject();
      ctx.mappings.listActiveByProduct.resolves([paypal, { ...stripe, currency: 'cad' }, { ...stripe, priceVariantCode: 'special' }]);
      for (const product of [null, { enabled: false, defaultProvider: 'paypal' },
        { enabled: true, defaultProvider: 'apple' }, { enabled: true, defaultProvider: 'stripe' }]) {
        ctx.products.findByCode.resolves(product);
        expect((await ctx.subject.listPlans('example_notes')).plans[0])
          .to.include({ checkoutAvailable: false, checkoutProvider: null, unitAmount: null });
      }
      ctx.mappings.listActiveByProduct.resolves([paypal, stripe]);
      ctx.providers.isEnabled.withArgs('stripe').returns(false);
      expect((await ctx.subject.listPlans('example_notes')).plans[0])
        .to.include({ checkoutAvailable: false, checkoutProvider: null, unitAmount: null });
    });

    it('does not advertise checkout for free, usage or incomplete plans', async () => {
      const ctx = createSubject();
      const [plan] = await ctx.plans.listPublic();
      for (const billingInterval of ['free', 'usage', 'month']) {
        ctx.plans.listPublic.resolves([{ ...plan, billingInterval }]);
        if (billingInterval === 'month') ctx.entitlements.list.resolves([]);
        expect((await ctx.subject.listPlans('example_notes')).plans[0])
          .to.include({ checkoutAvailable: false, checkoutProvider: null });
      }
    });

    it('includes plan entitlements for internal product clients', async () => {
      const ctx = createSubject();

      const result = await ctx.subject.listPlans('example_notes');
      const plan = result.plans[0];

      expect(plan).to.not.equal(undefined);
      if (!plan) return;
      expect(plan).to.include({ currency: 'usd', unitAmount: 399 });
      expect(plan.entitlements).to.deep.equal({ 'usage.ai_credits.topup': 500 });
      expect(ctx.entitlements.list.calledWith('example_notes', 'ai_credits_500')).to.equal(true);
    });
  });

  describe('upsertSubscriptionFromProvider', () => {
    it('uses the serialized lifecycle transition and wakes its durable activation delivery', async () => {
      const ctx = createSubject();

      await ctx.subject.upsertSubscriptionFromProvider({
        provider: 'stripe',
        providerEnvironment: 'test',
        providerSubscriptionId: 'sub_123',
        billingAccountId: 42,
        productCode: 'example_notes',
        planCode: 'personal_monthly',
        status: 'active',
        currentPeriodStart: new Date('2026-07-01T00:00:00.000Z'),
        currentPeriodEnd: new Date('2026-08-01T00:00:00.000Z'),
        lifecycleSourceResourceId: 'evt_123',
        lifecycleSourceResourceType: 'event'
      });

      expect(ctx.subscriptions.applyLifecycleTransition.calledOnce).to.equal(true);
      expect(ctx.subscriptions.applyLifecycleTransition.firstCall.args[0].activationEvent).to.deep.include({
        eventType: 'subscription.activated',
        idempotencyKey: 'subscription.activated:stripe:evt_123'
      });
      expect(ctx.productEvents.wakeDelivery.calledOnceWith('event-1')).to.equal(true);
      expect(ctx.usage.grantSubscriptionCredits.calledOnce).to.equal(true);
      expect(ctx.usage.grantSubscriptionCredits.calledWithMatch({ providerEnvironment: 'test' })).to.equal(true);
    });

    it('does not wake or grant credits for a stale inactive provider event', async () => {
      const ctx = createSubject();
      ctx.subscriptions.applyLifecycleTransition.resolves({
        status: 'expired',
        subscriptionEntitled: false,
        stale: true,
        activated: false,
        activationEventId: null
      });

      await ctx.subject.upsertSubscriptionFromProvider({
        provider: 'paypal',
        providerSubscriptionId: 'I-123',
        billingAccountId: 42,
        productCode: 'example_notes',
        planCode: 'personal_monthly',
        status: 'expired',
        lifecycleSourceResourceId: 'WH-OLD'
      });

      expect(ctx.productEvents.wakeDelivery.notCalled).to.equal(true);
      expect(ctx.usage.grantSubscriptionCredits.notCalled).to.equal(true);
    });
  });

  describe('updateAccountContact', () => {
    it('updates billing account contact metadata and provider customers by account id', async () => {
      const ctx = createSubject();
      ctx.internalBilling.listProviderCustomers.resolves([
        { provider: 'stripe', providerCustomerId: 'cus_123' }
      ]);

      const result = await ctx.subject.updateAccountContact('example_notes', {
        accountId: '123',
        accountType: 'user',
        email: 'billing@example.com',
        displayName: 'Billing Contact'
      });

      expect(ctx.accounts.upsert.calledOnce).to.equal(true);
      expect(ctx.accounts.upsert.calledWithMatch({
        productCode: 'example_notes',
        accountId: '123',
        accountType: 'user',
        email: 'billing@example.com',
        displayName: 'Billing Contact'
      })).to.equal(true);
      expect(ctx.internalBilling.listProviderCustomers.calledOnceWith(42)).to.equal(true);
      expect(ctx.providers.getProvider.calledOnceWith('stripe')).to.equal(true);
      expect(ctx.stripeProvider.updateCustomerContact.calledOnceWith({
        providerCustomerId: 'cus_123',
        email: 'billing@example.com',
        displayName: 'Billing Contact'
      })).to.equal(true);
      expect(result).to.deep.equal({
        productCode: 'example_notes',
        accountId: '123',
        email: 'billing@example.com',
        displayName: 'Billing Contact'
      });
    });
  });

  describe('deleteAccount', () => {
    it('delegates legacy requests to the durable canonical bridge without direct provider effects', async () => {
      const ctx = createSubject();

      const completed = {
        productCode: 'example_notes',
        accountId: '123',
        deleted: true,
        contactAnonymized: true,
        canceledSubscriptions: [{ provider: 'stripe', providerSubscriptionId: 'sub_123', status: 'canceled' }],
        warnings: [],
        warningCodes: []
      };

      ctx.deletion.deleteAccount.resolves(completed);

      expect(await ctx.subject.deleteAccount('example_notes', {
        accountId: '123',
        accountType: 'user',
        reason: 'user_account_deletion',
        requestedBy: 'fixture'
      })).equal(completed);
      sinon.assert.calledOnceWithExactly(ctx.deletion.deleteAccount, {
        productCode: 'example_notes',
        accountId: '123',
        accountType: 'user'
      });
      sinon.assert.notCalled(ctx.providers.getProvider);
      sinon.assert.notCalled(ctx.accounts.markDeletedAndAnonymize);
      sinon.assert.notCalled(ctx.subscriptions.cancelActiveForAccount);
    });

    it('propagates pending deletion rather than fabricating legacy success', async () => {
      const ctx = createSubject();

      ctx.deletion.deleteAccount.rejects(new Error('account_deletion_in_progress'));

      const [result] = await Promise.allSettled([ctx.subject.deleteAccount('example_notes', {
        accountId: '123',
        accountType: 'user'
      })]);

      expect(result.status).equal('rejected');
      sinon.assert.notCalled(ctx.providers.getProvider);
      sinon.assert.notCalled(ctx.accounts.markDeletedAndAnonymize);
    });
  });
});
