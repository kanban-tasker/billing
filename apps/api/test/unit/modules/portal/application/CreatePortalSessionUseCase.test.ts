import { expect } from 'chai';
import sinon from 'sinon';
import { HttpError } from '../../../../../src/http/errors.js';
import { CreatePortalSessionUseCase } from '../../../../../src/modules/portal/application/CreatePortalSessionUseCase.js';
import type { BillingProvider } from '@billing/types';

function createUseCase(overrides: {
  activeProvider?: BillingProvider | null;
  requestedProvider?: BillingProvider;
  providerCustomerId?: string | null;
} = {}) {
  const accounts = { findRow: sinon.stub().resolves({ id: 42 }) };
  const internal = {
    findProviderCustomerId: sinon.stub().resolves(overrides.providerCustomerId === undefined ? 'provider_customer_1' : overrides.providerCustomerId)
  };
  const subscriptions = {
    findActiveForAccount: sinon.stub().resolves(overrides.activeProvider === undefined ? { provider: 'stripe' } : overrides.activeProvider ? { provider: overrides.activeProvider } : undefined)
  };
  const provider = {
    createPortalSession: sinon.stub().resolves({
      provider: overrides.requestedProvider ?? overrides.activeProvider ?? 'stripe',
      portalUrl: 'https://portal.example.test'
    })
  };
  const providers = { getProvider: sinon.stub().returns(provider) };
  const metrics = { recordPortalCreated: sinon.stub() };

  const useCase = new CreatePortalSessionUseCase(
    accounts as any,
    internal as any,
    subscriptions as any,
    providers as any,
    metrics as any,
    { example_notes: ['https://app.example.test/success', 'https://app.example.test/cancel', 'https://app.example.test/account'] }
  );

  return { useCase, internal, providers, provider, metrics };
}

describe('CreatePortalSessionUseCase', () => {
  describe('execute', () => {
    it('preserves the native attempt in the provider portal return URL', async () => {
      const subject = createUseCase();
      const returnUrl = 'https://app.example.test/account?billingAttempt=00112233445566778899aabbccddeeff';
      await subject.useCase.execute('example_notes', { accountId: 'user-1', accountType: 'user', returnUrl });
      expect(subject.provider.createPortalSession.firstCall.args[0]).to.include({ returnUrl });
    });

    it('uses the active subscription provider by default', async () => {
      const subject = createUseCase({ activeProvider: 'paypal' });

      await subject.useCase.execute('example_notes', {
        accountId: 'user-1',
        accountType: 'user',
        returnUrl: 'https://app.example.test/account'
      });

      expect(subject.internal.findProviderCustomerId.calledWith(42, 'paypal')).to.equal(true);
      expect(subject.providers.getProvider.calledWith('paypal')).to.equal(true);
      expect(subject.metrics.recordPortalCreated.calledWith({ productCode: 'example_notes', provider: 'paypal' })).to.equal(true);
    });

    it('allows an explicit provider to override the active subscription provider', async () => {
      const subject = createUseCase({ activeProvider: 'stripe', requestedProvider: 'paypal' });

      await subject.useCase.execute('example_notes', {
        accountId: 'user-1',
        accountType: 'user',
        provider: 'paypal',
        returnUrl: 'https://app.example.test/account'
      });

      expect(subject.internal.findProviderCustomerId.calledWith(42, 'paypal')).to.equal(true);
      expect(subject.providers.getProvider.calledWith('paypal')).to.equal(true);
    });

    it('defaults to Stripe when no provider is requested and no active subscription exists', async () => {
      const subject = createUseCase({ activeProvider: null });

      await subject.useCase.execute('example_notes', {
        accountId: 'user-1',
        accountType: 'user',
        returnUrl: 'https://app.example.test/account'
      });

      expect(subject.internal.findProviderCustomerId.calledWith(42, 'stripe')).to.equal(true);
      expect(subject.providers.getProvider.calledWith('stripe')).to.equal(true);
    });

    it('fails cleanly when the selected provider customer does not exist', async () => {
      const subject = createUseCase({ activeProvider: 'stripe', providerCustomerId: null });

      try {
        await subject.useCase.execute('example_notes', {
          accountId: 'user-1',
          accountType: 'user',
          returnUrl: 'https://app.example.test/account'
        });
        expect.fail('Expected portal creation to fail.');
      } catch (error) {
        expect(error).to.be.instanceOf(HttpError);
        expect((error as HttpError).status).to.equal(404);
        expect((error as HttpError).detail).to.equal('Billing customer not found.');
      }
    });

    it('directs active Google Play subscriptions to external management', async () => {
      const subject = createUseCase({ activeProvider: 'google_play' });

      try {
        await subject.useCase.execute('example_notes', {
          accountId: 'user-1',
          accountType: 'user',
          returnUrl: 'https://app.example.test/account'
        });
        expect.fail('Expected native portal rejection.');
      } catch (error) {
        expect(error).to.be.instanceOf(HttpError);
        expect((error as HttpError).status).to.equal(400);
        expect((error as HttpError).detail).to.include('Google Play subscription settings');
      }

      expect(subject.internal.findProviderCustomerId.notCalled).to.equal(true);
      expect(subject.providers.getProvider.notCalled).to.equal(true);
    });
  });
});
