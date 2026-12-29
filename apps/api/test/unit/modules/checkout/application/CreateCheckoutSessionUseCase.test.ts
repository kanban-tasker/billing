import { CheckoutCreationService } from '../../../../../src/modules/checkout/application/CheckoutCreationService.js';
import type {
  ProviderOperation,
  ProviderOperationInput
} from '../../../../../src/modules/providers/domain/ProviderOperationRepository.js';
import { expect } from 'chai';
import sinon from 'sinon';
import { CreateCheckoutSessionUseCase } from '../../../../../src/modules/checkout/application/CreateCheckoutSessionUseCase.js';

function createUseCase(
  overrides: {
    productDefaultProvider?: 'stripe' | 'paypal' | 'apple' | 'google_play';
    mappingProvider?: 'stripe' | 'paypal' | 'apple' | 'google_play';
    mappingPriceVariantCode?: string;
    mappingCurrency?: string;
    billingInterval?: 'free' | 'month' | 'year' | 'one_time' | 'usage';
    planPublic?: boolean;
    entitlementCount?: number;
    mappingMetadata?: unknown;
  } = {}
) {
  const plans = {
    find: sinon
      .stub()
      .resolves({
        planCode: 'pro_monthly',
        public: overrides.planPublic ?? true,
        enabled: true,
        billingInterval: overrides.billingInterval ?? 'month'
      })
  };
  const products = {
    findByCode: sinon.stub().resolves({
      productCode: 'example_notes',
      defaultProvider: overrides.productDefaultProvider ?? 'stripe',
      enabled: true
    })
  };
  const entitlements = {
    list: sinon
      .stub()
      .resolves(
        Array.from({ length: overrides.entitlementCount ?? 1 }, () => ({ key: 'workspace_access', value: true }))
      )
  };
  const mappings = {
    findActiveMapping: sinon.stub().resolves({
      provider: overrides.mappingProvider ?? overrides.productDefaultProvider ?? 'stripe',
      priceVariantCode: overrides.mappingPriceVariantCode ?? 'default',
      currency: overrides.mappingCurrency ?? 'usd',
      providerPriceId: 'provider_price_1',
      metadata: overrides.mappingMetadata
    })
  };
  const accounts = { upsert: sinon.stub().resolves({ id: 42, lifecycle_generation: 1 }) };
  const checkoutSessions = {
    findByIdempotencyKey: sinon.stub().resolves(null),
    create: sinon.stub().resolves({ id: 100 }),
    markCreated: sinon.stub().resolves({ id: 100 }),
    markFailed: sinon.stub().resolves(),
    findRecoverable: sinon.stub()
  };
  const internal = {
    findProviderCustomerId: sinon.stub().resolves(null),
    createProviderCustomer: sinon.stub().resolves()
  };
  const provider = {
    findOrCreateCustomer: sinon.stub().resolves('provider_customer_1'),
    createCheckoutSession: sinon.stub().resolves({
      provider: overrides.mappingProvider ?? overrides.productDefaultProvider ?? 'stripe',
      checkoutUrl: 'https://checkout.example.test',
      providerSessionId: 'session_1'
    })
  };
  const providers = { getProvider: sinon.stub().returns(provider) };
  const subscriptions = { findStatusForAccount: sinon.stub().resolves(null) };
  const metrics = { recordCheckoutCreated: sinon.stub() };

  const destinations = {
    example_notes: [
      'https://app.example.test/success',
      'https://app.example.test/cancel',
      'https://app.example.test/account'
    ]
  };
  checkoutSessions.findRecoverable.callsFake(async () => ({
    id: 100,
    identity: 'test-checkout',
    status: 'pending',
    creation: checkoutSessions.create.lastCall.args[0].creation
  }));
  const operations = {
    execute: async (
      input: ProviderOperationInput,
      perform: (operation: ProviderOperation, signal: AbortSignal) => Promise<unknown>
    ) => perform({ id: 'operation', input, providerKey: 'stable-key', result: null }, new AbortController().signal)
  };
  const creation = new CheckoutCreationService(
    checkoutSessions as any,
    providers as any,
    internal as any,
    operations as any,
    { stripe: 'test', paypal: 'sandbox' },
    destinations
  );
  const useCase = new CreateCheckoutSessionUseCase(
    plans as any,
    entitlements as any,
    products as any,
    mappings as any,
    accounts as any,
    checkoutSessions as any,
    providers as any,
    subscriptions as any,
    metrics as any,
    destinations,
    creation,
    { stripe: 'test', paypal: 'sandbox' }
  );

  return { useCase, entitlements, mappings, checkoutSessions, internal, providers, provider, subscriptions };
}

describe('CreateCheckoutSessionUseCase', () => {
  describe('execute', () => {
    it('does not add a label when the selected mapping has not opted in', async () => {
      const subject = createUseCase({ billingInterval: 'one_time' });
      await subject.useCase.execute('example_notes', {
        accountId: 'user-1', accountType: 'user', planCode: 'premium_themes_pack',
        successUrl: 'https://app.example.test/success', cancelUrl: 'https://app.example.test/cancel'
      });
      expect(subject.checkoutSessions.create.firstCall.args[0].creation.checkout).to.not.have.property('paymentStatementLabel');
      expect(subject.provider.createCheckoutSession.firstCall.args[0]).to.not.have.property('paymentStatementLabel');
    });

    it('recovers the frozen label rather than reapplying changed catalog metadata', async () => {
      const subject = createUseCase({ billingInterval: 'one_time', mappingMetadata: { paymentStatementLabel: 'NOTESDEMO1' } });
      const request = {
        accountId: 'user-1', accountType: 'user' as const, planCode: 'ai_credits_500',
        successUrl: 'https://app.example.test/success', cancelUrl: 'https://app.example.test/cancel',
        idempotencyKey: 'pending-checkout'
      };
      await subject.useCase.execute('example_notes', request);
      const saved = subject.checkoutSessions.create.firstCall.args[0];
      // A pre-deployment pending request has no label; its Stripe parameters must remain identical.
      delete saved.creation.checkout.paymentStatementLabel;
      subject.checkoutSessions.findByIdempotencyKey.resolves({
        id: 100, request_hash: saved.requestHash, status: 'pending', creation_json: saved.creation
      });
      subject.provider.createCheckoutSession.resetHistory();
      await subject.useCase.execute('example_notes', request);
      expect(subject.provider.createCheckoutSession.firstCall.args[0]).to.not.have.property('paymentStatementLabel');
      sinon.assert.calledOnce(subject.checkoutSessions.create);
    });

    for (const billingInterval of ['one_time', 'month'] as const) {
      it(`freezes the catalog payment label only for ${billingInterval} checkout`, async () => {
        const subject = createUseCase({ billingInterval, mappingMetadata: { paymentStatementLabel: 'NOTESDEMO1' } });
        await subject.useCase.execute('example_notes', {
          accountId: 'user-1', accountType: 'user', planCode: 'ai_credits_500',
          successUrl: 'https://app.example.test/success', cancelUrl: 'https://app.example.test/cancel'
        });
        const saved = subject.checkoutSessions.create.firstCall.args[0].creation.checkout;
        const sent = subject.provider.createCheckoutSession.firstCall.args[0];
        if (billingInterval === 'one_time') {
          expect(saved.paymentStatementLabel).to.equal('NOTESDEMO1');
          expect(sent.paymentStatementLabel).to.equal(saved.paymentStatementLabel);
        } else {
          expect(saved).to.not.have.property('paymentStatementLabel');
          expect(sent).to.not.have.property('paymentStatementLabel');
        }
      });
    }

    it('preserves the native attempt in provider return URLs and the durable request', async () => {
      const subject = createUseCase();
      const attempt = '00112233445566778899aabbccddeeff';
      const input = {
        accountId: 'user-1',
        accountType: 'user' as const,
        planCode: 'pro_monthly',
        successUrl: `https://app.example.test/success?billingAttempt=${attempt}`,
        cancelUrl: `https://app.example.test/cancel?billingAttempt=${attempt}`
      };
      await subject.useCase.execute('example_notes', input);
      expect(subject.provider.createCheckoutSession.firstCall.args[0]).to.include({
        successUrl: input.successUrl,
        cancelUrl: input.cancelUrl
      });
      expect(subject.checkoutSessions.create.firstCall.args[0].request).to.deep.equal(input);
    });

    it('defaults checkout mapping to product provider, default variant, and usd', async () => {
      const subject = createUseCase({ productDefaultProvider: 'stripe' });

      await subject.useCase.execute('example_notes', {
        accountId: 'user-1',
        accountType: 'user',
        planCode: 'pro_monthly',
        successUrl: 'https://app.example.test/success',
        cancelUrl: 'https://app.example.test/cancel'
      });

      expect(
        subject.mappings.findActiveMapping.calledWith('example_notes', 'pro_monthly', 'stripe', 'default', 'usd')
      ).to.equal(true);
      expect(subject.providers.getProvider.calledWith('stripe')).to.equal(true);
      expect(subject.provider.createCheckoutSession.firstCall.args[0].metadata).to.include({
        provider: 'stripe',
        price_variant_code: 'default',
        currency: 'usd'
      });
      expect(subject.provider.createCheckoutSession.firstCall.args[0].mode).to.equal('subscription');
    });

    it('uses explicit provider, price variant, and currency when supplied', async () => {
      const subject = createUseCase({
        mappingProvider: 'paypal',
        mappingPriceVariantCode: 'legacy_2026',
        mappingCurrency: 'eur'
      });

      await subject.useCase.execute('example_notes', {
        accountId: 'user-1',
        accountType: 'user',
        planCode: 'pro_monthly',
        provider: 'paypal',
        priceVariantCode: 'legacy_2026',
        currency: 'eur',
        successUrl: 'https://app.example.test/success',
        cancelUrl: 'https://app.example.test/cancel'
      });

      expect(
        subject.mappings.findActiveMapping.calledWith('example_notes', 'pro_monthly', 'paypal', 'legacy_2026', 'eur')
      ).to.equal(true);
      expect(subject.providers.getProvider.calledWith('paypal')).to.equal(true);
      expect(subject.provider.createCheckoutSession.firstCall.args[0].metadata).to.include({
        provider: 'paypal',
        price_variant_code: 'legacy_2026',
        currency: 'eur'
      });
    });

    it('rejects Google Play before creating a hosted checkout session', async () => {
      const subject = createUseCase();

      try {
        await subject.useCase.execute('example_notes', {
          accountId: 'user-1',
          accountType: 'user',
          planCode: 'personal_monthly',
          provider: 'google_play',
          successUrl: 'https://app.example.test/success',
          cancelUrl: 'https://app.example.test/cancel'
        });
        expect.fail('Expected native checkout rejection.');
      } catch (error) {
        expect(error).to.include({ status: 400 });
        expect(error).to.have.property('detail').that.includes('/internal/google-play/purchases/verify');
      }

      expect(subject.mappings.findActiveMapping.notCalled).to.equal(true);
      expect(subject.providers.getProvider.notCalled).to.equal(true);
    });

    it('uses payment mode for one-time plans', async () => {
      const subject = createUseCase({ billingInterval: 'one_time' });

      await subject.useCase.execute('example_notes', {
        accountId: 'user-1',
        accountType: 'user',
        planCode: 'premium_themes_pack',
        successUrl: 'https://app.example.test/success',
        cancelUrl: 'https://app.example.test/cancel'
      });

      expect(subject.provider.createCheckoutSession.firstCall.args[0].mode).to.equal('payment');
      expect(subject.subscriptions.findStatusForAccount.notCalled).to.equal(true);
    });

    it('refreshes stale stored provider customer ids before creating checkout', async () => {
      const subject = createUseCase();
      subject.internal.findProviderCustomerId.resolves('stale_provider_customer');
      subject.provider.findOrCreateCustomer.resolves('current_provider_customer');

      await subject.useCase.execute('example_notes', {
        accountId: 'user-1',
        accountType: 'user',
        planCode: 'pro_monthly',
        successUrl: 'https://app.example.test/success',
        cancelUrl: 'https://app.example.test/cancel'
      });

      expect(subject.internal.createProviderCustomer.calledWith(42, 'stripe', 'current_provider_customer')).to.equal(
        true
      );
      expect(subject.provider.createCheckoutSession.firstCall.args[0].providerCustomerId).to.equal(
        'current_provider_customer'
      );
    });

    it('rejects subscription checkout when the account already has an active subscription', async () => {
      const subject = createUseCase();
      subject.subscriptions.findStatusForAccount.resolves({
        plan_code: 'personal_monthly',
        status: 'active'
      });

      try {
        await subject.useCase.execute('example_notes', {
          accountId: 'user-1',
          accountType: 'user',
          planCode: 'personal_monthly',
          successUrl: 'https://app.example.test/success',
          cancelUrl: 'https://app.example.test/cancel'
        });
        expect.fail('Expected conflict.');
      } catch (error) {
        expect(error).to.have.property('status', 409);
      }

      expect(subject.subscriptions.findStatusForAccount.calledWith('example_notes', 'user-1')).to.equal(true);
      expect(subject.provider.createCheckoutSession.notCalled).to.equal(true);
    });

    it('does not start a second checkout during a trial with cancellation scheduled', async () => {
      const subject = createUseCase();
      subject.subscriptions.findStatusForAccount.resolves({
        plan_code: 'pro_monthly', status: 'trialing', cancel_at_period_end: true,
        current_period_end: String(Math.floor(Date.now() / 1000) + 60)
      });
      const result = await subject.useCase.execute('example_notes', {
        accountId: 'user-1', accountType: 'user', planCode: 'pro_monthly',
        successUrl: 'https://app.example.test/success', cancelUrl: 'https://app.example.test/cancel'
      }).catch(error => error);
      expect(result).to.have.property('status', 409);
      expect(subject.provider.createCheckoutSession.notCalled).equal(true);
    });

    it('lets a lapsed account check out when the provider status is still active', async () => {
      const subject = createUseCase();
      subject.subscriptions.findStatusForAccount.resolves({
        plan_code: 'pro_monthly', status: 'active', current_period_end: new Date(Date.now() - 60_000).toISOString()
      });
      await subject.useCase.execute('example_notes', {
        accountId: 'user-1', accountType: 'user', planCode: 'pro_monthly',
        successUrl: 'https://app.example.test/success', cancelUrl: 'https://app.example.test/cancel'
      });
      expect(subject.provider.createCheckoutSession.calledOnce).equal(true);
    });

    it('rejects non-public plans before provider checkout', async () => {
      const subject = createUseCase({ planPublic: false });

      try {
        await subject.useCase.execute('example_notes', {
          accountId: 'user-1',
          accountType: 'user',
          planCode: 'pro_monthly',
          successUrl: 'https://app.example.test/success',
          cancelUrl: 'https://app.example.test/cancel'
        });
        expect.fail('Expected not found.');
      } catch (error) {
        expect(error).to.have.property('status', 404);
      }

      expect(subject.mappings.findActiveMapping.notCalled).to.equal(true);
      expect(subject.provider.createCheckoutSession.notCalled).to.equal(true);
    });

    it('rejects an incomplete catalog before contacting a provider', async () => {
      const subject = createUseCase({ entitlementCount: 0 });

      try {
        await subject.useCase.execute('example_notes', {
          accountId: 'user-1',
          accountType: 'user',
          planCode: 'personal_monthly',
          successUrl: 'https://app.example.test/success',
          cancelUrl: 'https://app.example.test/cancel'
        });
        expect.fail('Expected catalog failure.');
      } catch (error) {
        expect(error).to.include({ status: 503, code: 'billing_catalog_incomplete' });
      }

      expect(subject.mappings.findActiveMapping.notCalled).to.equal(true);
      expect(subject.provider.createCheckoutSession.notCalled).to.equal(true);
    });

    it('rejects idempotency key reuse with different request parameters', async () => {
      const subject = createUseCase();
      subject.checkoutSessions.findByIdempotencyKey.resolves({
        request_hash: 'differently-computed-for-test',
        status: 'created',
        checkout_url: 'https://checkout.example.test/existing',
        provider_session_id: 'session_existing'
      });
      const request = {
        accountId: 'user-1',
        accountType: 'user' as const,
        planCode: 'pro_monthly',
        successUrl: 'https://app.example.test/success',
        cancelUrl: 'https://app.example.test/cancel',
        idempotencyKey: 'upgrade-click-1'
      };
      try {
        await subject.useCase.execute('example_notes', request);
        expect.fail('Expected conflict.');
      } catch (error) {
        expect(error).to.have.property('status', 409);
      }
      expect(subject.provider.createCheckoutSession.notCalled).to.equal(true);
    });

    it('returns existing active checkout session for matching idempotency key', async () => {
      const subject = createUseCase();
      const request = {
        accountId: 'user-1',
        accountType: 'user' as const,
        planCode: 'pro_monthly',
        successUrl: 'https://app.example.test/success',
        cancelUrl: 'https://app.example.test/cancel',
        idempotencyKey: 'upgrade-click-2'
      };
      await subject.useCase.execute('example_notes', request);
      const requestHash = subject.checkoutSessions.create.firstCall.args[0].requestHash;
      subject.provider.createCheckoutSession.resetHistory();
      subject.checkoutSessions.findByIdempotencyKey.resolves({
        request_hash: requestHash,
        status: 'created',
        checkout_url: 'https://checkout.example.test/existing',
        provider_session_id: 'session_existing'
      });

      const result = await subject.useCase.execute('example_notes', request);

      expect(result).to.include({
        checkoutUrl: 'https://checkout.example.test/existing',
        providerSessionId: 'session_existing'
      });
      expect(subject.provider.createCheckoutSession.notCalled).to.equal(true);
    });

    it('returns existing checkout sessions when SQLite stored expires_at as numeric text', async () => {
      const subject = createUseCase();
      const request = {
        accountId: 'user-1',
        accountType: 'user' as const,
        planCode: 'pro_monthly',
        successUrl: 'https://app.example.test/success',
        cancelUrl: 'https://app.example.test/cancel',
        idempotencyKey: 'upgrade-click-3'
      };
      await subject.useCase.execute('example_notes', request);
      const requestHash = subject.checkoutSessions.create.firstCall.args[0].requestHash;
      subject.provider.createCheckoutSession.resetHistory();
      subject.checkoutSessions.findByIdempotencyKey.resolves({
        request_hash: requestHash,
        status: 'created',
        checkout_url: 'https://checkout.example.test/existing',
        provider_session_id: 'session_existing',
        expires_at: '1781201399000'
      });

      const result = await subject.useCase.execute('example_notes', request);

      expect(result).to.include({
        checkoutUrl: 'https://checkout.example.test/existing',
        providerSessionId: 'session_existing',
        expiresAt: '2026-06-11T18:09:59.000Z'
      });
      expect(subject.provider.createCheckoutSession.notCalled).to.equal(true);
    });
  });
});
