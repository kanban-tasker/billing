import { expect } from 'chai';
import sinon from 'sinon';
import { RenewableWork } from '../../../../../src/modules/jobs/application/RenewableWork.js';
import { LeaseLostError } from '../../../../../src/modules/jobs/domain/WorkLease.js';

describe('RenewableWork', () => {
  afterEach(() => sinon.restore());
  describe('run', () => {
    it('does not execute work when the initial claim is no longer owned', async () => {
      const work = sinon.stub().resolves();
      const result = await Promise.allSettled([new RenewableWork(30).run(async () => false, work)]);
      expect(result[0]?.status).to.equal('rejected'); expect(work.notCalled).to.equal(true);
    });
    it('renews during active work and cancels it after ownership loss', async () => {
      const clock = sinon.useFakeTimers();
      const renew = sinon.stub().onFirstCall().resolves(true).onSecondCall().resolves(true).onThirdCall().resolves(false);
      const result = Promise.allSettled([new RenewableWork(30).run(renew, signal => new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }))]);
      await clock.tickAsync(65);
      const [outcome] = await result;
      expect(outcome?.status).to.equal('rejected');
      if (outcome?.status === 'rejected') expect(outcome.reason).to.be.instanceOf(LeaseLostError);
      expect(renew.callCount).to.equal(3);
      await clock.tickAsync(100); expect(renew.callCount).to.equal(3);
    });
  });
});
