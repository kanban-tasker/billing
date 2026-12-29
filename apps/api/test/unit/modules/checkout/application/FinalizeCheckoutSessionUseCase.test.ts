import { expect } from 'chai';
import sinon from 'sinon';
import { FinalizeCheckoutSessionUseCase } from '../../../../../src/modules/checkout/application/FinalizeCheckoutSessionUseCase.js';

describe('FinalizeCheckoutSessionUseCase', () => {
  function createSubject(overrides: Partial<Record<string, any>> = {}) {
    const checkout = {
      id: 7,
      billing_account_id: 10,
      product_code: 'example_notes',
      plan_code: 'premium_themes_pack',
      provider: 'paypal',
      provider_session_id: 'ORDER-1',
      checkout_mode: 'payment',
      price_variant_code: 'default',
      currency: 'usd',
      status: 'created'
    };
    const checkoutSessions = {
      findByProviderSession: sinon.stub().resolves(checkout),
      markCompleted: sinon.stub().resolves({ ...checkout, status: 'completed' })
    };
    const accounts = {
      findRow: sinon.stub().resolves({
        id: 10,
        external_account_id: 'account-1',
        external_account_type: 'user'
      })
    };
    const provider = {
      finalizeCheckoutSession: sinon.stub().resolves({
        provider: 'paypal',
        providerSessionId: 'ORDER-1',
        status: 'COMPLETED',
        raw: {},
        capture: {
          providerPaymentIntentId: 'ORDER-1',
          providerChargeId: 'CAPTURE-1',
          status: 'COMPLETED',
          amount: 500,
          currency: 'usd',
          raw: { id: 'CAPTURE-1' }
        }
      })
    };
    const providers = { getProvider: sinon.stub().returns(provider) };
    const purchases = { fulfillCheckout: sinon.stub(), upsertCompleted: sinon.stub().resolves({ id: 22, status: 'completed' }) };
    const entitlements = { list: sinon.stub().resolves([{ featureKey: 'premium_themes', value: { type: 'boolean', value: true } }]) };
    const grants = { replaceForPurchase: sinon.stub().resolves([]) };
    const subscriptions = {
      upsertFromProvider: sinon.stub().resolves(),
      applyLifecycleTransition: sinon.stub().callsFake(async (input: any) => ({
        status: input.subscription.status,
        subscriptionEntitled: input.subscription.status === 'active' || input.subscription.status === 'trialing',
        stale: false,
        activated: input.subscription.status === 'active' || input.subscription.status === 'trialing',
        activationEventId: input.subscription.status === 'active' || input.subscription.status === 'trialing'
          ? 'subscription-event-1'
          : null
      }))
    };
    const timeline = { append: sinon.stub().resolves({}) };
    const usage = {
      preparePurchaseCredits: sinon.stub().resolves(null),
      grantPurchaseCredits: sinon.stub().resolves({
        id: 301,
        productCode: 'example_notes',
        billingAccountId: 10,
        externalAccountId: 'account-1',
        meterCode: 'ai_credits',
        grantType: 'purchased_topup',
        sourceProvider: 'paypal',
        sourceType: 'purchase',
        sourceId: '22',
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
      grantSubscriptionCredits: sinon.stub().resolves()
    };
    const productEvents = { publish: sinon.stub().resolves(), wakeDelivery: sinon.stub().resolves() };
    purchases.fulfillCheckout.callsFake(async () => ({
      purchase: { id: 22, status: 'completed' }, fulfilled: true,
      creditGrant: await usage.grantPurchaseCredits(), eventId: 'purchase-event-1'
    }));
    const subject = new FinalizeCheckoutSessionUseCase(
      overrides.checkoutSessions ?? checkoutSessions,
      overrides.accounts ?? accounts,
      overrides.providers ?? providers,
      overrides.purchases ?? purchases,
      overrides.entitlements ?? entitlements,
      overrides.grants ?? grants,
      overrides.subscriptions ?? subscriptions,
      overrides.timeline ?? timeline,
      overrides.usage ?? usage,
      overrides.productEvents ?? productEvents,
      overrides.checkpoint
    );
    return { subject, checkoutSessions, accounts, provider, providers, purchases, entitlements, grants, subscriptions, timeline, usage, productEvents, checkout };
  }

  describe('execute', () => {
    it('does not consume the client checkpoint during provider webhook finalization', async () => {
      const checkpoint = { beforeFinalize: sinon.stub().rejects(new Error('must not run')) };
      const ctx = createSubject({ checkpoint });
      const result = await ctx.subject.execute('example_notes', { provider: 'paypal', providerSessionId: 'ORDER-1' });
      expect(result.fulfilled).to.equal(true);
      expect(checkpoint.beforeFinalize.notCalled).to.equal(true);
      expect(ctx.provider.finalizeCheckoutSession.calledOnce).to.equal(true);
    });
    it('runs the optional checkpoint after ownership validation and before provider or grant work', async () => {
      const checkpoint = { beforeFinalize: sinon.stub().rejects(new Error('controlled checkpoint')) };
      const ctx = createSubject({ checkpoint });
      await Promise.allSettled([ctx.subject.execute('example_notes', { provider: 'paypal', providerSessionId: 'ORDER-1', accountId: 'account-1' })]);
      expect(ctx.accounts.findRow.calledBefore(checkpoint.beforeFinalize)).to.equal(true);
      expect(checkpoint.beforeFinalize.firstCall.args[0]).to.deep.equal({ productCode: 'example_notes', accountId: 10,
        checkoutId: 7, provider: 'paypal', providerSessionId: 'ORDER-1' });
      expect(ctx.provider.finalizeCheckoutSession.notCalled).to.equal(true);
      expect(ctx.purchases.fulfillCheckout.notCalled).to.equal(true);
    });
    it('does not consume a checkpoint for a different account or product', async () => {
      const checkpoint = { beforeFinalize: sinon.stub().resolves() }; const ctx = createSubject({ checkpoint });
      ctx.accounts.findRow.resolves({ id: 11 });
      await Promise.allSettled([
        ctx.subject.execute('example_notes', { provider: 'paypal', providerSessionId: 'ORDER-1', accountId: 'other' }),
        ctx.subject.execute('other_product', { provider: 'paypal', providerSessionId: 'ORDER-1' })
      ]);
      expect(checkpoint.beforeFinalize.notCalled).to.equal(true);
      expect(ctx.provider.finalizeCheckoutSession.notCalled).to.equal(true);
    });
    it('records PayPal one-time purchases and grants entitlements after capture completion', async () => {
      const ctx = createSubject();

      const result = await ctx.subject.execute('example_notes', { provider: 'paypal', providerSessionId: 'ORDER-1' });

      expect(result).to.include({ provider: 'paypal', status: 'completed', fulfilled: true, purchaseId: 22 });
      expect(result.creditGrant).to.deep.include({
        id: 301,
        productCode: 'example_notes',
        planCode: 'premium_themes_pack',
        meterCode: 'ai_credits',
        grantType: 'purchased_topup',
        creditsGranted: 500,
        creditsRemaining: 500,
        sourceProvider: 'paypal',
        sourceType: 'purchase',
        sourceId: '22',
        createdAt: '2026-06-27T17:00:00.000Z'
      });
      expect(ctx.provider.finalizeCheckoutSession.calledWith({ providerSessionId: 'ORDER-1', mode: 'payment' })).to.equal(true);
      expect(ctx.purchases.fulfillCheckout.firstCall.args[0].purchase).to.include({
        billingAccountId: 10, productCode: 'example_notes', planCode: 'premium_themes_pack',
        providerCheckoutSessionId: 'ORDER-1', providerChargeId: 'CAPTURE-1', amount: 500
      });
      expect(ctx.productEvents.wakeDelivery.calledWith('purchase-event-1')).to.equal(true);
      expect(ctx.grants.replaceForPurchase.called).to.equal(false);
      expect(ctx.checkoutSessions.markCompleted.called).to.equal(false);

    });

    it('returns pending without granting access when PayPal order is not completed', async () => {
      const ctx = createSubject();
      ctx.provider.finalizeCheckoutSession.resolves({
        provider: 'paypal',
        providerSessionId: 'ORDER-1',
        status: 'PAYER_ACTION_REQUIRED',
        raw: {}
      });

      const result = await ctx.subject.execute('example_notes', { provider: 'paypal', providerSessionId: 'ORDER-1' });

      expect(result).to.include({ fulfilled: false, checkoutMode: 'payment' });
      expect(result).not.to.have.property('creditGrant');
      expect(ctx.purchases.upsertCompleted.called).to.equal(false);
      expect(ctx.grants.replaceForPurchase.called).to.equal(false);
    });

    it('does not append duplicate timeline rows for already completed checkout finalization', async () => {
      const ctx = createSubject();
      ctx.checkout.status = 'completed';

      const result = await ctx.subject.execute('example_notes', { provider: 'paypal', providerSessionId: 'ORDER-1' });

      expect(result).to.include({ fulfilled: true, purchaseId: 22 });
      expect(result.creditGrant).to.not.equal(undefined);
      expect(ctx.timeline.append.called).to.equal(false);
      expect(ctx.purchases.fulfillCheckout.calledOnce).to.equal(true);
      expect(ctx.grants.replaceForPurchase.calledOnce).to.equal(false);
    });

    it('mirrors active PayPal subscriptions after approval', async () => {
      const ctx = createSubject();
      ctx.checkout.checkout_mode = 'subscription';
      ctx.checkout.plan_code = 'pro_monthly';
      ctx.provider.finalizeCheckoutSession.resolves({
        provider: 'paypal',
        providerSessionId: 'SUB-1',
        status: 'ACTIVE',
        raw: {},
        subscription: {
          providerSubscriptionId: 'SUB-1',
          status: 'active',
          rawStatus: 'ACTIVE',
          metadata: { id: 'SUB-1' }
        }
      });

      const result = await ctx.subject.execute('example_notes', { provider: 'paypal', providerSessionId: 'ORDER-1' });

      expect(result).to.include({ fulfilled: true, checkoutMode: 'subscription', subscriptionId: 'SUB-1' });
      expect(result).not.to.have.property('creditGrant');
      expect(ctx.subscriptions.applyLifecycleTransition.firstCall.args[0].subscription).to.include({
        provider: 'paypal',
        providerEnvironment: 'default',
        providerSubscriptionId: 'SUB-1',
        billingAccountId: 10,
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        status: 'active'
      });
      expect(ctx.usage.grantSubscriptionCredits.calledWithMatch({ productCode: 'example_notes', planCode: 'pro_monthly', providerEnvironment: 'default', providerSubscriptionId: 'SUB-1' })).to.equal(true);
    });

    it('mirrors active Stripe subscriptions during checkout return finalization', async () => {
      const ctx = createSubject();
      ctx.checkout.provider = 'stripe';
      ctx.checkout.provider_session_id = 'cs_1';
      ctx.checkout.checkout_mode = 'subscription';
      ctx.checkout.plan_code = 'pro_monthly';
      ctx.provider.finalizeCheckoutSession.resolves({
        provider: 'stripe',
        providerSessionId: 'cs_1',
        status: 'active',
        raw: {},
        subscription: {
          providerSubscriptionId: 'sub_1',
          status: 'active',
          rawStatus: 'active',
          currentPeriodStart: new Date('2026-05-01T00:00:00Z'),
          currentPeriodEnd: new Date('2026-06-01T00:00:00Z'),
          cancelAtPeriodEnd: false,
          metadata: { id: 'sub_1' }
        }
      });

      const result = await ctx.subject.execute('example_notes', { provider: 'stripe', providerSessionId: 'ORDER-1' });

      expect(result).to.include({ provider: 'stripe', status: 'active', checkoutMode: 'subscription', fulfilled: true, subscriptionId: 'sub_1' });
      expect(ctx.provider.finalizeCheckoutSession.calledWith({ providerSessionId: 'ORDER-1', mode: 'subscription' })).to.equal(true);
      expect(ctx.subscriptions.applyLifecycleTransition.firstCall.args[0].subscription).to.include({
        provider: 'stripe',
        providerEnvironment: 'default',
        providerSubscriptionId: 'sub_1',
        billingAccountId: 10,
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        status: 'active'
      });
      expect(ctx.subscriptions.applyLifecycleTransition.firstCall.args[0].subscription.currentPeriodStart?.toISOString()).to.equal('2026-05-01T00:00:00.000Z');
      expect(ctx.usage.grantSubscriptionCredits.calledWithMatch({ provider: 'stripe', providerEnvironment: 'default', providerSubscriptionId: 'sub_1' })).to.equal(true);
      expect(ctx.subscriptions.applyLifecycleTransition.firstCall.args[0].activationEvent).to.deep.include({
        productCode: 'example_notes',
        billingAccountId: 10,
        eventType: 'subscription.activated',
        idempotencyKey: 'subscription.activated:stripe:ORDER-1',
        source: {
          provider: 'stripe',
          resourceType: 'checkout_session',
          resourceId: 'ORDER-1'
        },
      });
      expect(ctx.subscriptions.applyLifecycleTransition.firstCall.args[0].activationEvent.payload).to.include({
        planCode: 'pro_monthly',
        subscriptionId: 'sub_1',
        status: 'active',
        cancelAtPeriodEnd: false
      });
      expect(ctx.productEvents.wakeDelivery.calledWith('subscription-event-1')).to.equal(true);
      expect(ctx.timeline.append.calledOnce).to.equal(true);
      expect(ctx.timeline.append.calledWithMatch({ eventType: 'stripe.subscription.finalized' })).to.equal(true);
    });

    it('completes a stale checkout without reporting a fresh activation or granting access', async () => {
      const ctx = createSubject();
      ctx.checkout.provider = 'stripe';
      ctx.checkout.provider_session_id = 'cs_late';
      ctx.checkout.checkout_mode = 'subscription';
      ctx.provider.finalizeCheckoutSession.resolves({
        status: 'active',
        subscription: { providerSubscriptionId: 'sub_1', status: 'active', metadata: {} }
      });
      ctx.subscriptions.applyLifecycleTransition.resolves({
        status: 'canceled', subscriptionEntitled: false, stale: true, activated: false, activationEventId: null
      });

      const result = await ctx.subject.execute('example_notes', { provider: 'stripe', providerSessionId: 'cs_late' });

      expect(result).to.include({ status: 'canceled', fulfilled: false, subscriptionId: 'sub_1' });
      expect(ctx.checkoutSessions.markCompleted.calledOnceWithExactly(ctx.checkout.id)).to.equal(true);
      expect(ctx.timeline.append.called).to.equal(false);
      expect(ctx.usage.grantSubscriptionCredits.called).to.equal(false);
      expect(ctx.productEvents.wakeDelivery.called).to.equal(false);
      expect(ctx.productEvents.publish.called).to.equal(false);
    });

    it('mirrors non-access subscription states without reporting checkout fulfillment', async () => {
      const ctx = createSubject();
      ctx.checkout.provider = 'stripe';
      ctx.checkout.checkout_mode = 'subscription';
      ctx.checkout.plan_code = 'pro_monthly';
      ctx.provider.finalizeCheckoutSession.resolves({
        provider: 'stripe',
        providerSessionId: 'cs_1',
        status: 'canceled',
        raw: {},
        subscription: {
          providerSubscriptionId: 'sub_1',
          status: 'canceled',
          rawStatus: 'canceled',
          metadata: { id: 'sub_1' }
        }
      });

      const result = await ctx.subject.execute('example_notes', { provider: 'stripe', providerSessionId: 'ORDER-1' });

      expect(result).to.include({ provider: 'stripe', status: 'canceled', checkoutMode: 'subscription', fulfilled: false, subscriptionId: 'sub_1' });
      expect(ctx.subscriptions.applyLifecycleTransition.firstCall.args[0].subscription).to.include({ status: 'canceled' });
      expect(ctx.usage.grantSubscriptionCredits.called).to.equal(false);
    });

    it('rejects checkout finalization for a mismatched account', async () => {
      const ctx = createSubject();
      ctx.accounts.findRow.resolves({ id: 99, external_account_id: 'other', external_account_type: 'user' });

      try {
        await ctx.subject.execute('example_notes', {
          provider: 'paypal',
          providerSessionId: 'ORDER-1',
          accountId: 'other',
          accountType: 'user'
        });
        expect.fail('Expected bad request');
      } catch (error) {
        expect(error).to.have.property('status', 400);
      }
      expect(ctx.provider.finalizeCheckoutSession.called).to.equal(false);
    });

    it('rejects checkout finalization for another product', async () => {
      const ctx = createSubject();

      try {
        await ctx.subject.execute('other_product', { provider: 'paypal', providerSessionId: 'ORDER-1' });
        expect.fail('Expected not found');
      } catch (error) {
        expect(error).to.have.property('status', 404);
      }
    });
  });
});
