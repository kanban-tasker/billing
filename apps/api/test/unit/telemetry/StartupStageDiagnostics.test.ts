import { expect } from 'chai';
import sinon from 'sinon';
import { StartupStageDiagnostics } from '../../../src/telemetry/StartupStageDiagnostics.js';

describe('StartupStageDiagnostics', () => {
  describe('compositionReady', () => {
    it('emits only a fixed completed marker without claiming import duration', () => {
      const write = sinon.spy();
      new StartupStageDiagnostics(write).compositionReady();
      expect(write.calledOnceWithExactly({ message: 'billing.startup-stage', stage: 'composition-ready',
        outcome: 'completed', durationMs: 0, timingMeasured: false })).to.equal(true);
    });
  });

  describe('measureAsync', () => {
    it('executes work exactly once and retains the original successful value', async () => {
      const write = sinon.spy();
      const clock = sinon.stub().onFirstCall().returns(10).onSecondCall().returns(25);
      const diagnostics = new StartupStageDiagnostics(write, clock);
      const result = { privateValue: 'never export business data' };
      const work = sinon.stub().resolves(result);
      expect(await diagnostics.measureAsync('database-compatibility', work)).to.equal(result);
      expect(work.calledOnce).to.equal(true);
      expect(write.firstCall.args[0]).to.include({ stage: 'database-compatibility', outcome: 'started', timingMeasured: false });
      expect(write.secondCall.args[0]).to.include({ outcome: 'completed', durationMs: 15, timingMeasured: true });
      expect(JSON.stringify(write.args)).not.to.contain('privateValue');
    });

    for (const synchronous of [true, false]) {
      it(`preserves the exact ${synchronous ? 'synchronous' : 'asynchronous'} business failure`, async () => {
        const write = sinon.spy();
        const failure = new Error('private credentials, SQL and URL');
        const work = synchronous ? sinon.stub().throws(failure) : sinon.stub().rejects(failure);
        const diagnostics = new StartupStageDiagnostics(write, () => 0);
        const [result] = await Promise.allSettled([diagnostics.measureAsync('rate-limits', work)]);
        expect(result?.status).to.equal('rejected');
        if (result?.status === 'rejected') expect(result.reason).to.equal(failure);
        expect(work.calledOnce).to.equal(true);
        expect(write.secondCall.args[0]).to.include({ outcome: 'failed', durationMs: 0, timingMeasured: true });
        expect(JSON.stringify(write.args)).not.to.contain(failure.message);
      });
    }

    it('does not let clock or output failures replay work or replace its original result/error', async () => {
      const write = sinon.stub().throws(new Error('private output failure'));
      const clock = sinon.stub().throws(new Error('private clock failure'));
      const diagnostics = new StartupStageDiagnostics(write, clock);
      const work = sinon.stub().resolves('original result');
      expect(await diagnostics.measureAsync('telemetry', work)).to.equal('original result');
      expect(work.calledOnce).to.equal(true);

      const failure = new Error('original business failure');
      const failedWork = sinon.stub().rejects(failure);
      const [result] = await Promise.allSettled([diagnostics.measureAsync('scheduler', failedWork)]);
      if (result?.status === 'rejected') expect(result.reason).to.equal(failure);
      else throw new Error('Original failure was swallowed.');
      expect(failedWork.calledOnce).to.equal(true);
    });

    it('marks invalid, backwards or excessive monotonic elapsed values as unmeasured', async () => {
      for (const elapsed of [NaN, Infinity, -1, 3600001]) {
        const write = sinon.spy();
        const clock = sinon.stub().onFirstCall().returns(0).onSecondCall().returns(elapsed);
        await new StartupStageDiagnostics(write, clock).measureAsync('migration', async () => undefined);
        expect(write.secondCall.args[0]).to.include({ durationMs: 0, timingMeasured: false });
      }
    });

    it('rejects unapproved stage labels without changing business dispatch', async () => {
      const write = sinon.spy();
      const work = sinon.stub().resolves(7);
      const diagnostics = new StartupStageDiagnostics(write);
      expect(await diagnostics.measureAsync('private SQL' as 'telemetry', work)).to.equal(7);
      expect(write.called).to.equal(false);
      expect(work.calledOnce).to.equal(true);
    });
  });

  describe('start', () => {
    it('completes the listener only when its callback is signalled and only once', () => {
      const write = sinon.spy();
      const finish = new StartupStageDiagnostics(write, () => 0).start('http-listening');
      expect(write.calledOnce).to.equal(true);
      finish('completed');
      finish('failed');
      expect(write.calledTwice).to.equal(true);
      expect(write.secondCall.args[0]).to.include({ stage: 'http-listening', outcome: 'completed' });
    });
  });
});
