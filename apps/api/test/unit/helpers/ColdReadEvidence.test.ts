import { expect } from 'chai';
import { ColdReadEvidence, coldPhaseComplete, coldReadOptions, coldReadRequestId, remainingReadinessBudget } from '../../integration/fixtures/cold-read-evidence.js';

describe('ColdReadEvidence', () => {
  it('caps every readiness fetch and pause by the same original monotonic deadline', () => {
    expect(remainingReadinessBudget(150000, 0, 1000)).to.equal(1000);
    expect(remainingReadinessBudget(150000, 149990.2, 1000)).to.equal(9);
    expect(remainingReadinessBudget(150000, 149995, 100)).to.equal(5);
    expect(remainingReadinessBudget(150000, 150000, 1000)).to.equal(0);
    expect(remainingReadinessBudget(150000, 150001, 100)).to.equal(0);
  });

  it('refuses a warm comparison after skipped, failed, uncertain or incompletely retained cold requests', () => {
    const phase = { skipped: 0, transportFailures: 0, statuses: { 200: 300 } };
    expect(coldPhaseComplete(300, 90001, 90301, phase)).to.equal(true);
    expect(coldPhaseComplete(300, 90001, 90300, phase)).to.equal(false);
    expect(coldPhaseComplete(300, 90001, 90301, { ...phase, skipped: 1 })).to.equal(false);
    expect(coldPhaseComplete(300, 90001, 90301, { ...phase, transportFailures: 1 })).to.equal(false);
    expect(coldPhaseComplete(300, 90001, 90301, { ...phase, statuses: { 200: 299, 503: 1 } })).to.equal(false);
  });

  it('bounds cohort, offered rate, cardinality and paired duration', () => {
    expect(coldReadOptions({})).to.deep.equal({ accounts: 300, rate: 50, retained: 0 });
    for (const value of ['', 'NaN', 'Infinity', '0', '1.5', '201']) {
      expect(() => coldReadOptions({ BILLING_COLD_REQUESTS_PER_SECOND: value })).to.throw();
    }
    expect(() => coldReadOptions({ BILLING_COLD_RETAINED_KEYS: '30001' })).to.throw();
    expect(() => coldReadOptions({ BILLING_COLD_ACCOUNTS: '6000', BILLING_COLD_REQUESTS_PER_SECOND: '200' })).to.throw();
    expect(coldReadOptions({ BILLING_COLD_RETAINED_KEYS: '90000' }).retained).to.equal(90000);
  });

  it('retains fixed aggregates but no account, SQL, request identity or arbitrary process output', () => {
    const evidence = new ColdReadEvidence(3);
    evidence.observeLine('private process SQL and token');
    evidence.observe({ requestId: coldReadRequestId('cold', 0), operation: 'status', stage: 'query-execution',
      pool: 'limiter', outcome: 'success', timingMeasured: true, durationMs: 12, sql: 'private SQL' });
    evidence.observeLine('info: billing.stage-timing ' + JSON.stringify({ requestId: coldReadRequestId('warm', 1),
      operation: 'entitlements', stage: 'request', outcome: 'success', timingMeasured: true, durationMs: 0,
      diagnosticCoverage: 'observed', pendingStages: 0, droppedStages: 0 }));
    expect(evidence.summary().metrics.cold['status/query-execution/limiter']).to.include({ count: 1, totalMs: 12 });
    expect(evidence.summary().requests.warm).to.equal(1);
    expect(JSON.stringify(evidence.summary())).not.to.match(/private|requestId|sql/);
  });

  it('marks missing timing, dropped coverage, late completion and malformed numeric values', () => {
    const evidence = new ColdReadEvidence(3);
    const base = { requestId: coldReadRequestId('cold', 0), operation: 'status', stage: 'request', outcome: 'success' };
    evidence.observe({ ...base, timingMeasured: false, durationMs: 0, diagnosticCoverage: 'dropped' });
    evidence.observe({ ...base, timingMeasured: true, durationMs: Infinity, afterRequestEnd: true });
    evidence.observe({ ...base, stage: 'private-stage', timingMeasured: true, durationMs: 1 });
    evidence.observe({ ...base, requestId: coldReadRequestId('warm', 9), timingMeasured: true, durationMs: 1 });
    expect(evidence.summary().incomplete.cold).to.be.greaterThan(0);
    expect(evidence.summary().late.cold).to.equal(1);
    expect(evidence.summary().invalid).to.equal(2);
    expect(evidence.summary().metrics.cold).to.deep.equal({});
  });

  it('assembles fragmented lines and discards oversized lines through their newline before recovering', () => {
    const evidence = new ColdReadEvidence(3);
    const line = 'billing.stage-timing ' + JSON.stringify({ requestId: coldReadRequestId('cold', 0), operation: 'status',
      stage: 'request', outcome: 'success', timingMeasured: true, durationMs: 1,
      diagnosticCoverage: 'observed', pendingStages: 0, droppedStages: 0 });
    evidence.observeChunk(line.slice(0, 25));
    evidence.observeChunk(line.slice(25) + '\n' + 'x'.repeat(16000));
    evidence.observeChunk('x'.repeat(1000) + '\n' + line + '\n');
    expect(evidence.summary().requests.cold).to.equal(2);
    expect(evidence.summary().oversizedLines).to.equal(1);
    expect(evidence.summary().invalid).to.equal(0);
  });

  it('keeps known transaction omissions separate from observed requests and never claims complete coverage', () => {
    const evidence = new ColdReadEvidence(3);
    const base = { requestId: coldReadRequestId('cold', 2), operation: 'usage-summary', pool: 'financial' };
    for (let index = 0; index < 2; index++) evidence.observe({ ...base, stage: 'query-execution', outcome: 'unobserved',
      durationMs: 0, timingMeasured: false });
    evidence.observe({ ...base, stage: 'request', outcome: 'success', durationMs: 4, timingMeasured: true,
      diagnosticCoverage: 'dropped', pendingStages: 0, droppedStages: 2 });
    expect(evidence.summary().requests.cold).to.equal(1);
    expect(evidence.summary().incomplete.cold).to.equal(3);
    expect(evidence.summary().coverageByOperation.cold).to.deep.equal({ 'usage-summary/dropped': 1 });
    expect(evidence.summary().unmeasured.cold).to.deep.equal({ 'usage-summary/query-execution/financial/unobserved': 2 });
    expect(evidence.summary().timingComplete).to.equal(false);
  });

  it('projects only fixed failure families, never raw native codes or arbitrary error strings', () => {
    const evidence = new ColdReadEvidence(3);
    for (const family of ['lock-timeout', 'private-55P03']) evidence.observe({ requestId: coldReadRequestId('cold', 0),
      operation: 'status', stage: 'query-execution', pool: 'limiter', outcome: 'failed', timingMeasured: true,
      durationMs: 250, failureFamily: family });
    expect(evidence.summary().failureFamilies.cold).to.deep.equal({ 'query-execution/limiter/lock-timeout': 1,
      'query-execution/limiter/unknown': 1 });
    expect(JSON.stringify(evidence.summary())).not.to.contain('private');
  });

  it('retains only validated fixed limiter reasons from the existing diagnostic marker', () => {
    const evidence = new ColdReadEvidence(3);
    evidence.observeLine('BILLING_RATE_LIMIT_DIAGNOSTIC ' + JSON.stringify({ reason: 'admission', elapsedMs: 0, pending: 64,
      private: 'do-not-export' }));
    evidence.observeLine('BILLING_RATE_LIMIT_DIAGNOSTIC ' + JSON.stringify({ reason: 'private-reason', elapsedMs: 1, pending: 1 }));
    expect(evidence.summary().limiterFailures).to.deep.equal({ admission: 1 });
    expect(evidence.summary().invalid).to.equal(1);
    expect(JSON.stringify(evidence.summary())).not.to.match(/private|do-not-export/);
  });
});
