import { expect } from 'chai';
import sinon from 'sinon';
import { CheckoutCreationService } from '../../../../../src/modules/checkout/application/CheckoutCreationService.js';
import { ProviderOperationService } from '../../../../../src/modules/providers/application/ProviderOperationService.js';
import type { CheckoutSessionRepository } from '../../../../../src/modules/checkout/domain/CheckoutSessionRepository.js';
import type { InternalBillingRepository } from '../../../../../src/modules/internal/domain/InternalBillingRepository.js';
import type { RecoverableCheckout } from '../../../../../src/modules/checkout/domain/CheckoutCreation.js';

function fixture() {
  const record: RecoverableCheckout = {
    id: 1,
    identity: 'checkout-intent',
    status: 'pending',
    creation: {
      productCode: 'test',
      billingAccountId: 1,
      accountGeneration: 1,
      provider: 'stripe',
      environment: 'test',
      customer: { billingAccountId: 1, metadata: {} },
      checkout: {
        mode: 'payment',
        billingAccountId: 1,
        providerPriceId: 'price',
        metadata: {},
        successUrl: 'https://app.test/return',
        cancelUrl: 'https://app.test/return'
      }
    }
  };
  const sessions = { findRecoverable: sinon.stub().resolves(record) };
  const providers = { getProvider: sinon.stub(), isEnabled: sinon.stub().returns(false) };
  const operations = sinon.createStubInstance(ProviderOperationService);
  const service = new CheckoutCreationService(
    sessions as unknown as CheckoutSessionRepository,
    providers,
    {} as InternalBillingRepository,
    operations,
    { stripe: 'test' },
    { test: ['https://app.test/return'] }
  );
  return { record, sessions, providers, operations, service };
}

async function rejected(work: Promise<unknown>): Promise<void> {
  let failure: unknown;
  try {
    await work;
  } catch (error) {
    failure = error;
  }
  expect(failure).to.be.instanceOf(Error);
}

describe('CheckoutCreationService', () => {
  describe('recover', () => {
    it('does not recover historical records without a durable creation request', async () => {
      const { sessions, providers, service } = fixture();
      sessions.findRecoverable.resolves(null);
      expect(await service.recover(1)).to.equal(null);
      sinon.assert.notCalled(providers.getProvider);
    });

    it('does not create a new session for a completed checkout', async () => {
      const { record, providers, service } = fixture();
      record.status = 'completed';
      expect(await service.recover(1)).to.equal(null);
      sinon.assert.notCalled(providers.getProvider);
    });

    it('rejects a changed environment before provider or account mutation', async () => {
      const { record, providers, operations, service } = fixture();
      record.creation.environment = 'live';
      await rejected(service.recover(1));
      sinon.assert.notCalled(providers.getProvider);
      sinon.assert.notCalled(operations.execute);
    });

    it('rejects a revoked destination before provider or account mutation', async () => {
      const { record, providers, operations, service } = fixture();
      record.creation.checkout.successUrl = 'https://foreign.test/return';
      await rejected(service.recover(1));
      sinon.assert.notCalled(providers.getProvider);
      sinon.assert.notCalled(operations.execute);
    });

    it('preserves disabled-provider rejection during background recovery', async () => {
      const { providers, operations, service } = fixture();
      providers.getProvider.throws(new Error('Provider is disabled'));
      await rejected(service.recover(1));
      sinon.assert.notCalled(operations.execute);
    });
  });
});
