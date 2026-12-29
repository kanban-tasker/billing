import { expect } from 'chai';
import sinon from 'sinon';
import { BillingMutationService } from '../../../../../src/modules/mutations/application/BillingMutationService.js';
import type { BillingMutationIdentity, BillingMutationRepository } from '../../../../../src/modules/mutations/domain/BillingMutationRepository.js';
import { HttpError } from '../../../../../src/http/errors.js';
import { GooglePlayVerificationUnclaimedError } from '../../../../../src/modules/google-play/application/GooglePlayVerificationUnclaimedError.js';

describe('BillingMutationService', () => {
  const identity: BillingMutationIdentity = { productCode: 'fixture', accountId: 'one', operationId: 'receipt-one', kind: 'Apple' };
  function fixture() {
    const receipts = { admit: sinon.stub().resolves(true), finish: sinon.stub().resolves(), reconcile: sinon.stub() } satisfies BillingMutationRepository;
    return { receipts, service: new BillingMutationService(receipts) };
  }
  describe('execute', () => {
    it('persists success before returning and never replays an existing receipt', async () => {
      const { receipts, service } = fixture();
      const work = sinon.stub().resolves({ confirmed: true });
      expect(await service.execute(identity, 'hash', work)).deep.equal({ confirmed: true });
      sinon.assert.calledOnceWithExactly(receipts.finish, identity, 'succeeded');
      receipts.admit.resolves(false);
      expect((await Promise.allSettled([service.execute(identity, 'hash', work)]))[0]?.status).equal('rejected');
      sinon.assert.calledOnce(work);
    });
    for (const [kind, status, code, outcome] of [
      ['Apple', 400, 'apple_account_binding_mismatch', 'rejected'],
      ['Apple', 403, 'test_purchase_not_authorized', 'rejected'],
      ['Apple', 400, 'test_purchase_not_authorized', 'uncertain'],
      ['Apple', 500, 'test_purchase_not_authorized', 'uncertain'],
      ['Apple', 403, 'other', 'uncertain'],
      ['Apple', 409, 'test_purchase_consumption_conflict', 'uncertain'],
      ['GooglePlay', 403, 'test_purchase_not_authorized', 'uncertain'],
      ['GooglePlay', 503, 'google_play_operation_busy', 'uncertain'],
      ['Apple', 500, 'apple_account_binding_mismatch', 'uncertain'],
      ['Apple', 400, 'other', 'uncertain'],
      ['GooglePlay', 400, 'apple_account_binding_mismatch', 'uncertain'],
      ['Reserve', 409, 'usage_credits_insufficient', 'rejected'],
      ['Commit', 409, 'usage_credits_insufficient', 'uncertain']
    ] as const) {
      it(`classifies ${kind}/${status}/${code} as ${outcome} without replay`, async () => {
        const { receipts, service } = fixture();
        const error = new HttpError(status, 'Fixture failure', 'Fixture', code);
        const work = sinon.stub().rejects(error);
        const scoped = { ...identity, kind };
        const [result] = await Promise.allSettled([service.execute(scoped, 'hash', work)]);
        expect(result?.status).equal('rejected');
        if (result?.status === 'rejected') expect(result.reason).equal(error);
        sinon.assert.calledOnceWithExactly(receipts.finish, scoped, outcome, outcome === 'rejected' ? code : undefined);
        sinon.assert.calledOnce(work);
      });
    }
    it('does not signal a failed Play claim if persisting its rejection fails', async () => {
      const { receipts, service } = fixture();
      const scoped = { ...identity, kind: 'GooglePlay' as const };
      const failure = new Error('Receipt unavailable');
      receipts.finish.rejects(failure);
      const work = sinon.stub().rejects(new GooglePlayVerificationUnclaimedError());
      expect(await service.execute(scoped, 'hash', work).catch(error => error)).to.equal(failure);
      sinon.assert.calledOnceWithExactly(receipts.finish, scoped, 'rejected', 'google_play_verification_not_started');
      sinon.assert.calledOnce(work);
    });

    it('does not classify a different mutation kind as rejected on a failed Play claim', async () => {
      const { receipts, service } = fixture();
      const failure = new GooglePlayVerificationUnclaimedError();
      expect(await service.execute(identity, 'hash', sinon.stub().rejects(failure)).catch(error => error)).to.equal(failure);
      sinon.assert.calledOnceWithExactly(receipts.finish, identity, 'uncertain', undefined);
    });

    it('does not relay a reserved receipt signal thrown by the operation itself', async () => {
      const { receipts, service } = fixture();
      const scoped = { ...identity, kind: 'GooglePlay' as const };
      const work = sinon.stub().rejects(new HttpError(503, 'Unavailable', 'Busy', 'google_play_verification_not_started'));
      expect(await service.execute(scoped, 'hash', work).catch(error => error))
        .to.include({ status: 503, code: 'google_play_operation_busy' });
      sinon.assert.calledOnceWithExactly(receipts.finish, scoped, 'uncertain', undefined);
    });

    it('keeps transport failures uncertain', async () => {
      const { receipts, service } = fixture();
      await Promise.allSettled([service.execute(identity, 'hash', async () => { throw new Error('Lost response'); })]);
      sinon.assert.calledOnceWithExactly(receipts.finish, identity, 'uncertain', undefined);
    });
  });
});
