import { expect } from 'chai';
import sinon from 'sinon';
import type { BillingProviderAdapter } from '@billing/core';
import { AccountDeletionProviderService } from '../../../../../src/modules/accounts/application/AccountDeletionProviderService.js';
import { ProviderOperationService } from '../../../../../src/modules/providers/application/ProviderOperationService.js';
import type { AccountDeletionProviderStep } from '../../../../../src/modules/accounts/domain/AccountDeletionProviderStep.js';

describe('AccountDeletionProviderService', () => {
  const step: AccountDeletionProviderStep = {
    id: 12,
    deletionOperationId: 'deletion-one',
    productCode: 'test',
    billingAccountId: 1,
    accountGeneration: 4,
    resourceId: 8,
    provider: 'stripe',
    environment: 'sandbox',
    kind: 'subscription.cancel',
    request: { providerSubscriptionId: 'sub_one', mode: 'immediate' }
  };

  function fixture() {
    const operations = sinon.createStubInstance(ProviderOperationService);

    operations.execute.callsFake(async (input, perform) => perform({
      id: 'provider-operation-one',
      input,
      providerKey: 'frozen-provider-key',
      result: null
    }, new AbortController().signal));

    const cancel = sinon.stub().resolves({ provider: 'stripe', providerSubscriptionId: 'sub_one', status: 'canceled' });
    const update = sinon.stub().resolves();
    const verify = sinon.stub().resolves('sandbox');
    const provider = {
      provider: 'stripe',
      cancelSubscription: cancel,
      updateCustomerContact: update,
      verifiedSubscriptionEnvironment: verify
    } as unknown as BillingProviderAdapter;

    const getProvider = sinon.stub().returns(provider);
    const service = new AccountDeletionProviderService(
      { getProvider, isEnabled: () => true },
      operations,
      { stripe: 'sandbox', paypal: 'sandbox' }
    );

    return { service, operations, cancel, update, getProvider, verify };
  }

  describe('execute', () => {
    it('binds cancellation to the deletion owner, immutable payload and stable provider key', async () => {
      const { service, operations, cancel } = fixture();

      expect(await service.execute(step)).include({ kind: 'canceled', providerOperationId: 'provider-operation-one' });

      const accepted = operations.execute.firstCall.args[0];

      expect(accepted).include({
        kind: 'account-delete.subscription.cancel',
        deletionOperationId: 'deletion-one',
        accountGeneration: 4,
        identity: 'deletion-one:12',
        scope: 'subscription:8'
      });
      expect(accepted.request).deep.equal(step.request);
      sinon.assert.calledOnceWithExactly(cancel, { ...step.request, idempotencyKey: 'frozen-provider-key' });
    });

    it('freezes contact anonymization with the same provider idempotency protection', async () => {
      const { service, operations, update } = fixture();

      const contact: AccountDeletionProviderStep = {
        ...step,
        kind: 'customer.anonymize',
        request: { providerCustomerId: 'cus_one', email: null, displayName: null }
      };

      expect(await service.execute(contact)).include({ kind: 'anonymized' });
      expect(operations.execute.firstCall.args[0]).include({ kind: 'account-delete.customer.anonymize' });
      sinon.assert.calledOnceWithExactly(update, { ...contact.request, idempotencyKey: 'frozen-provider-key' });
    });

    for (const provider of ['apple', 'google_play']) {
      it(`preserves ${provider} external subscription management without canceling it`, async () => {
        const { service, operations, getProvider } = fixture();
        const result = await service.execute({ ...step, provider });

        expect(result).include({ kind: 'warning', warningCode: `${provider}_subscription_external_management_required` });
        sinon.assert.notCalled(operations.execute);
        sinon.assert.notCalled(getProvider);
      });
    }

    it('does not dispatch a stored operation to another provider environment', async () => {
      const { service, operations, getProvider } = fixture();
      const [outcome] = await Promise.allSettled([service.execute({ ...step, environment: 'production' })]);

      expect(outcome?.status).equal('rejected');
      sinon.assert.notCalled(operations.execute);
      sinon.assert.notCalled(getProvider);
    });

    it('verifies legacy environment and ownership before dispatch', async () => {
      const { service, operations, verify } = fixture();
      await service.execute({ ...step, environment: 'default' });
      sinon.assert.calledOnceWithExactly(verify, { providerSubscriptionId: 'sub_one', billingAccountId: 1, productCode: 'test' });
      expect(operations.execute.firstCall.args[0].environment).equal('sandbox');
    });
    for (const proof of [null, 'production']) {
      it(`rejects unproven/wrong environment: ${proof}`, async () => {
        const { service, operations, cancel, verify } = fixture(); verify.resolves(proof);
        const [result] = await Promise.allSettled([service.execute({ ...step, environment: 'default' })]);
        expect(result?.status).equal('rejected'); sinon.assert.notCalled(operations.execute); sinon.assert.notCalled(cancel);
      });
    }
    it('stops dispatch if canceled during provider verification', async () => {
      const { service, operations, verify } = fixture(); const controller = new AbortController();
      verify.callsFake(async () => { controller.abort(); return 'sandbox'; });
      const [result] = await Promise.allSettled([service.execute({ ...step, environment: 'default' }, controller.signal)]);
      expect(result?.status).equal('rejected'); sinon.assert.notCalled(operations.execute);
    });

    it('does not call an unconfirmed cancellation a successful deletion', async () => {
      const { service, cancel } = fixture();

      cancel.resolves({ provider: 'stripe', providerSubscriptionId: 'sub_one', status: 'active' });

      const [outcome] = await Promise.allSettled([service.execute(step)]);

      expect(outcome?.status).equal('rejected');
    });

    it('does not permit uncertain provider mutation replay without a verified replay contract', async () => {
      const { service, operations, cancel } = fixture();

      cancel.resolves({ provider: 'paypal', providerSubscriptionId: 'sub_one', status: 'canceled' });
      await service.execute({ ...step, provider: 'paypal' });

      expect(operations.execute.firstCall.args[0].replayWindowMs).equal(0);
    });
  });
});
