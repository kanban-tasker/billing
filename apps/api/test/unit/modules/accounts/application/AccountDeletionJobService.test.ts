import { expect } from 'chai';
import sinon from 'sinon';
import { AccountDeletionJobService } from '../../../../../src/modules/accounts/application/AccountDeletionJobService.js';
import { AccountDeletionRecoveryService } from '../../../../../src/modules/accounts/application/AccountDeletionRecoveryService.js';
import type { AccountDeletionRepository } from '../../../../../src/modules/accounts/domain/AccountDeletionRepository.js';

describe('AccountDeletionJobService', () => {
  const identity = { productCode: 'notesx', accountId: 'one', operationId: 'delete-one' };

  function fixture() {
    const operations = {
      accept: sinon.stub(),
      find: sinon.stub().resolves({ ...identity, status: 'pending', stage: 'provider_cleanup', failureCode: null, result: null }),
      claim: sinon.stub(),
      renew: sinon.stub(),
      defer: sinon.stub(),
      confirmProductDeletion: sinon.stub(),
      readCanceledSubscriptions: sinon.stub()
    } satisfies AccountDeletionRepository;

    const recovery = sinon.createStubInstance(AccountDeletionRecoveryService);
    const queue = { recoverDue: sinon.stub().resolves(0) };
    const service = new AccountDeletionJobService(operations, recovery, queue);

    return { operations, recovery, queue, service };
  }

  describe('process', () => {
    it('does not run another batch after Billing is ready for product confirmation', async () => {
      const f = fixture();

      f.operations.find.resolves({ status: 'ready_for_product_confirmation' });
      await f.service.process(identity, new AbortController().signal);

      sinon.assert.notCalled(f.recovery.process);
      sinon.assert.notCalled(f.operations.confirmProductDeletion);
    });

    it('turns continuation into an explicit deferred job rather than completing accepted work', async () => {
      const f = fixture();

      f.recovery.process.resolves('pending');

      const [result] = await Promise.allSettled([f.service.process(identity, new AbortController().signal)]);

      expect(result.status).equal('rejected');

      if (result.status === 'rejected') {
        expect(result.reason.code).equal('account_deletion_in_progress');
        expect(result.reason.retryAfterSeconds).equal(30);
      }

      sinon.assert.callCount(f.recovery.process, 16);
    });

    it('never retries an attention outcome as a fresh provider operation', async () => {
      const f = fixture();

      f.operations.find.resolves({ status: 'attention' });

      const [result] = await Promise.allSettled([f.service.process(identity, new AbortController().signal)]);

      expect(result.status).equal('rejected');

      if (result.status === 'rejected')
        expect(result.reason.code).equal('billing_operation_attention');

      sinon.assert.notCalled(f.recovery.process);
    });

    it('propagates lost ownership without completing or replacing the operation', async () => {
      const f = fixture();

      f.recovery.process.resolves('lost');

      const [result] = await Promise.allSettled([f.service.process(identity, new AbortController().signal)]);

      expect(result.status).equal('rejected');

      if (result.status === 'rejected')
        expect(result.reason.name).equal('LeaseLostError');
    });
  });

  describe('ready continuation', () => {
    it('finishes consecutive ready stages in one job without a scheduler delay', async () => {
      const f = fixture();
      f.recovery.process.onCall(0).resolves('pending');
      f.recovery.process.onCall(1).resolves('pending');
      f.recovery.process.onCall(2).resolves('ready');
      await f.service.process(identity, new AbortController().signal);
      sinon.assert.callCount(f.recovery.process, 3);
    });
  });

  describe('sweep', () => {
    it('uses a bounded durable dispatch recovery batch', async () => {
      const f = fixture();

      await f.service.sweep();

      sinon.assert.calledOnceWithExactly(f.queue.recoverDue, 100);
    });
  });
});
