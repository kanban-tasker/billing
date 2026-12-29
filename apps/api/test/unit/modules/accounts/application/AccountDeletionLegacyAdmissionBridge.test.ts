import { expect } from 'chai';
import sinon from 'sinon';
import { AccountDeletionLegacyAdmissionBridge } from '../../../../../src/modules/accounts/application/AccountDeletionLegacyAdmissionBridge.js';
import { AccountDeletionRequestPolicy } from '../../../../../src/modules/accounts/application/AccountDeletionRequestPolicy.js';
import { AccountDeletionService } from '../../../../../src/modules/accounts/application/AccountDeletionService.js';
import type { AccountDeletionSnapshot } from '../../../../../src/modules/accounts/domain/AccountDeletionRepository.js';

describe('AccountDeletionLegacyAdmissionBridge', () => {
  const input = { productCode: 'notesx', accountId: 'one', accountType: 'user' };

  const operation: AccountDeletionSnapshot = {
    operationId: 'canonical-operation',
    status: 'processing',
    stage: 'provider_cleanup',
    failureCode: null,
    result: null
  };

  describe('accept', () => {
    it('joins canonical account work with the same fingerprint as a new-client request', async () => {
      const repository = { acceptForAccount: sinon.stub().resolves({ status: 'existing', operation }) };
      const bridge = new AccountDeletionLegacyAdmissionBridge(repository);

      expect(await bridge.accept(input)).equal(operation);
      sinon.assert.calledOnceWithExactly(repository.acceptForAccount, {
        ...input,
        fingerprint: AccountDeletionRequestPolicy.fingerprint(input)
      });
    });

    it('does not create a separate workflow when accepted request semantics differ', async () => {
      const repository = { acceptForAccount: sinon.stub().resolves({ status: 'conflict' }) };
      const bridge = new AccountDeletionLegacyAdmissionBridge(repository);
      const [result] = await Promise.allSettled([bridge.accept(input)]);

      expect(result.status).equal('rejected');

      if (result.status === 'rejected')
        expect(result.reason.code).equal('account_deletion_conflict');
    });
  });

  describe('requireCompleted', () => {
    it('never treats pending, attention or Billing-ready as legacy deletion success', () => {
      const bridge = new AccountDeletionLegacyAdmissionBridge({ acceptForAccount: sinon.stub() });

      for (const status of ['pending', 'processing', 'attention', 'ready_for_product_confirmation'] as const) {
        expect(() => bridge.requireCompleted({ ...operation, status })).throw();
      }

      expect(() => bridge.requireCompleted({ ...operation, status: 'completed' })).throw();
      expect(bridge.requireCompleted({
        ...operation,
        status: 'completed',
        stage: 'completed',
        result: { canceledSubscriptionCount: 0, contactAnonymized: true, warningCodes: [] }
      }).status).equal('completed');
    });
  });

  describe('deleteAccount', () => {
    it('reads the actual canonical completed result without confirming or replaying provider work', async () => {
      const repository = {
        acceptForAccount: sinon.stub().resolves({
          status: 'existing',
          operation: {
            ...operation,
            status: 'completed',
            stage: 'completed',
            result: { canceledSubscriptionCount: 1, contactAnonymized: true, warningCodes: [] }
          }
        })
      };

      const service = sinon.createStubInstance(AccountDeletionService);

      const details = {
        productCode: input.productCode,
        accountId: input.accountId,
        deleted: true,
        contactAnonymized: true,
        canceledSubscriptions: [{ provider: 'stripe' as const, providerSubscriptionId: 'sub_original', status: 'canceled' }],
        warnings: []
      };

      service.resultDetails.resolves(details);

      expect(await new AccountDeletionLegacyAdmissionBridge(repository, service).deleteAccount(input)).equal(details);
      sinon.assert.calledOnceWithExactly(service.resultDetails, { ...input, operationId: 'canonical-operation' });
      sinon.assert.notCalled(service.confirm);
    });

    it('does not return Billing-ready as product-completed legacy success', async () => {
      const repository = {
        acceptForAccount: sinon.stub().resolves({
          status: 'existing',
          operation: {
            ...operation,
            status: 'ready_for_product_confirmation',
            stage: 'product_confirmation',
            result: { canceledSubscriptionCount: 0, contactAnonymized: true, warningCodes: [] }
          }
        })
      };

      const service = sinon.createStubInstance(AccountDeletionService);
      const [result] = await Promise.allSettled([new AccountDeletionLegacyAdmissionBridge(repository, service).deleteAccount(input)]);

      expect(result.status).equal('rejected');
      sinon.assert.notCalled(service.resultDetails);
      sinon.assert.notCalled(service.confirm);
    });
  });
});
