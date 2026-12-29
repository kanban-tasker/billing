import { performance } from 'node:perf_hooks';
import { expect } from 'chai';
import sinon from 'sinon';
import { applePhase, timeAppleVerification } from '../../../src/telemetry/AppleVerificationTiming.js';
import { sanitizeLogMetadata } from '../../../src/telemetry/SafeTelemetry.js';

function recorder() {
  return { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub() };
}

describe('Apple verification timing', () => {
  it('keeps concurrent phases separate and emits one bounded summary per invocation', async () => {
    const mutation = recorder();
    const direct = recorder();
    await Promise.all([
      timeAppleVerification(mutation, 'appleAdmissionMs', async () => {
        await timeAppleVerification(mutation, 'appleProofMs', async () => {
          applePhase('appleBindingMs');
          await Promise.resolve();
          applePhase('appleAllowanceMs');
          return 'private-proof';
        });
      }),
      timeAppleVerification(direct, 'appleProofMs', async () => {
        applePhase('appleRecoveryMs');
        await Promise.resolve();
        applePhase('untrusted' as never);
      })
    ]);
    sinon.assert.calledOnce(mutation.info);
    sinon.assert.calledOnce(direct.info);
    const [message, metadata] = mutation.info.firstCall.args;
    expect(message).equal('billing.apple-verification');
    expect(metadata).to.have.keys('durationMs', 'outcome', 'appleAdmissionMs', 'appleProofMs',
      'appleBindingMs', 'appleAllowanceMs', 'appleReceiptMs');
    expect(metadata.outcome).equal('success');
    expect(sanitizeLogMetadata(metadata)).to.deep.equal(metadata);
    expect(direct.info.firstCall.args[1]).to.have.keys('durationMs', 'outcome', 'appleProofMs', 'appleRecoveryMs');
    for (const [key, value] of Object.entries(metadata)) {
      if (key !== 'outcome') expect(value).to.be.a('number').and.within(0, 3600000);
    }
  });

  it('keeps untrusted values, proofs and identifiers out of duration fields', () => {
    expect(sanitizeLogMetadata({
      appleReceiptMs: 53, appleAccountMs: 'private', appleProofMs: true, appleChainLockMs: Infinity,
      appleTimelineMs: -2, appleLifecycleMs: 3600001, appleAllowanceMs: 1.5, appleSettlementMs: {},
      appleSecretMs: 21, transactionId: 'secret', accountId: 'private', signedTransactionInfo: 'proof'
    })).to.deep.equal({ appleReceiptMs: 53 });
  });

  it('preserves a failed mutation and receipt timing without logging the error', async () => {
    const log = recorder();
    const failure = new Error('secret');
    const [result] = await Promise.allSettled([
      timeAppleVerification(log, 'appleAdmissionMs', () =>
        timeAppleVerification(log, 'appleProofMs', async () => { throw failure; }))
    ]);
    expect(result).deep.equal({ status: 'rejected', reason: failure });
    sinon.assert.calledOnce(log.info);
    expect(log.info.firstCall.args[1]).to.have.keys('durationMs', 'outcome', 'appleAdmissionMs', 'appleProofMs', 'appleReceiptMs');
    expect(log.info.firstCall.args[1].outcome).equal('failed');
  });

  it('runs once with no measurements when the diagnostic clock fails', async () => {
    const log = recorder();
    const work = sinon.stub().resolves(42);
    const clock = sinon.stub(performance, 'now').throws(new Error('clock'));
    try {
      expect(await timeAppleVerification(log, 'appleProofMs', work)).equal(42);
    } finally {
      clock.restore();
    }
    sinon.assert.calledOnce(work);
    sinon.assert.notCalled(log.info);
  });

  it('never retries or changes the result when the exporter fails', async () => {
    const log = recorder();
    log.info.throws(new Error('exporter'));
    const failure = new Error('work');
    const work = sinon.stub().onFirstCall().resolves(42).onSecondCall().rejects(failure);
    expect(await timeAppleVerification(log, 'appleProofMs', work)).equal(42);
    const [result] = await Promise.allSettled([timeAppleVerification(log, 'appleProofMs', work)]);
    expect(result).deep.equal({ status: 'rejected', reason: failure });
    sinon.assert.calledTwice(work);
  });
});
