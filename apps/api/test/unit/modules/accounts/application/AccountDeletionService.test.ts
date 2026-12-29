import { expect } from 'chai';
import sinon from 'sinon';
import { AccountDeletionService } from '../../../../../src/modules/accounts/application/AccountDeletionService.js';
import type { AccountDeletionRepository, AccountDeletionSnapshot } from '../../../../../src/modules/accounts/domain/AccountDeletionRepository.js';

describe('AccountDeletionService', () => {
  const identity = { productCode: 'notesx', accountId: 'one', operationId: 'deletion-one' };

  function fixture() {
    const operation: AccountDeletionSnapshot = {
      operationId: identity.operationId,
      status: 'pending',
      stage: 'snapshot_subscriptions',
      failureCode: null,
      result: null
    };

    const repository = {
      accept: sinon.stub().resolves({ status: 'accepted', operation }),
      find: sinon.stub().resolves(operation),
      claim: sinon.stub(),
      renew: sinon.stub(),
      defer: sinon.stub(),
      confirmProductDeletion: sinon.stub().resolves(true),
      readCanceledSubscriptions: sinon.stub().resolves([])
    } satisfies AccountDeletionRepository;

    return { repository, service: new AccountDeletionService(repository), operation };
  }

  describe('accept', () => {
    it('uses a stable request fingerprint bound to product, account and type', async () => {
      const f = fixture();

      await f.service.accept({ ...identity, accountType: 'user' });
      await f.service.accept({ ...identity, accountType: 'user' });

      const first = f.repository.accept.firstCall.args[0];

      expect(first.fingerprint).match(/^[a-f0-9]{64}$/);
      expect(f.repository.accept.secondCall.args[0].fingerprint).equal(first.fingerprint);

      await f.service.accept({ ...identity, productCode: 'another', accountType: 'user' });

      expect(f.repository.accept.thirdCall.args[0].fingerprint).not.equal(first.fingerprint);
    });

    it('does not replace accepted work when a reused identity conflicts', async () => {
      const f = fixture();

      f.repository.accept.resolves({ status: 'conflict' });

      const [result] = await Promise.allSettled([f.service.accept({ ...identity, accountType: 'user' })]);

      expect(result.status).equal('rejected');

      if (result.status === 'rejected')
        expect(result.reason.code).equal('account_deletion_conflict');

      sinon.assert.notCalled(f.repository.confirmProductDeletion);
    });

    it('rejects invalid identities and unsupported account types before persistence', async () => {
      const f = fixture();

      for (const input of [
        { ...identity, operationId: 'invalid/id', accountType: 'user' },
        { ...identity, operationId: '.invalid-leading-character', accountType: 'user' },
        { ...identity, accountId: 'x'.repeat(241), accountType: 'user' },
        { ...identity, accountType: 'unsupported' }
      ]) {
        const [result] = await Promise.allSettled([f.service.accept(input)]);

        expect(result.status).equal('rejected');
      }

      sinon.assert.notCalled(f.repository.accept);
    });
  });

  describe('confirm', () => {
    it('does not confirm an operation outside its authenticated product/account identity', async () => {
      const f = fixture();

      f.repository.find.resolves(null);

      const [result] = await Promise.allSettled([f.service.confirm(identity)]);

      expect(result.status).equal('rejected');
      sinon.assert.notCalled(f.repository.confirmProductDeletion);
    });

    it('keeps incomplete provider cleanup behind the product-confirmation gate', async () => {
      const f = fixture();

      f.repository.confirmProductDeletion.resolves(false);

      const [result] = await Promise.allSettled([f.service.confirm(identity)]);

      expect(result.status).equal('rejected');

      if (result.status === 'rejected')
        expect(result.reason.code).equal('account_deletion_not_ready');
    });
  });

  describe('resultDetails', () => {
    it('returns immutable complete provider outcomes with safe warning text', async () => {
      const f = fixture();

      Object.assign(f.operation, {
        status: 'ready_for_product_confirmation',
        stage: 'product_confirmation',
        result: {
          canceledSubscriptionCount: 1,
          contactAnonymized: true,
          warningCodes: ['google_play_subscription_external_management_required']
        }
      });
      f.repository.readCanceledSubscriptions.resolves([{ provider: 'stripe', providerSubscriptionId: 'sub_owned', status: 'canceled' }]);

      const details = await f.service.resultDetails(identity);

      expect(details.canceledSubscriptions).deep.equal([{ provider: 'stripe', providerSubscriptionId: 'sub_owned', status: 'canceled' }]);
      expect(details.warningCodes).deep.equal(['google_play_subscription_external_management_required']);
      expect(details.warnings[0]).include('Google Play');
      sinon.assert.calledOnceWithExactly(f.repository.readCanceledSubscriptions, identity);
      sinon.assert.notCalled(f.repository.confirmProductDeletion);
    });

    it('does not fabricate an empty cancellation list or read private results before completion', async () => {
      const f = fixture();
      let [result] = await Promise.allSettled([f.service.resultDetails(identity)]);

      expect(result.status).equal('rejected');
      sinon.assert.notCalled(f.repository.readCanceledSubscriptions);

      Object.assign(f.operation, {
        status: 'completed',
        stage: 'completed',
        result: { canceledSubscriptionCount: 1, contactAnonymized: true, warningCodes: [] }
      });
      [result] = await Promise.allSettled([f.service.resultDetails(identity)]);

      expect(result.status).equal('rejected');
    });
  });
});
