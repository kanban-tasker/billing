import { expect } from 'chai';
import sinon from 'sinon';
import { createHash } from 'node:crypto';
import { StagingAcceptanceFaults } from '../../../../../src/modules/acceptance/infrastructure/StagingAcceptanceFaults.js';
import { DurableFaultConsumption } from '../../../../../src/modules/acceptance/infrastructure/DurableFaultConsumption.js';
import type { StagingFaultRule } from '../../../../../src/modules/acceptance/infrastructure/StagingFaultConfiguration.js';
import type { ProviderEventClaim } from '../../../../../src/modules/webhooks/domain/ProviderEventClaim.js';
import { LeaseLostError } from '../../../../../src/modules/jobs/domain/WorkLease.js';
import { HttpError, problem } from '../../../../../src/http/errors.js';
import { createRequest, createResponse } from 'node-mocks-http';
import { sanitizeLogMetadata } from '../../../../../src/telemetry/SafeTelemetry.js';
import { job } from '../../../helpers/job.js';

describe('StagingAcceptanceFaults', () => {
  const now = Date.parse('2026-09-20T00:00:00Z');
  const common = { ruleId: 'b765c904-945e-4f03-93a3-e2e876fffd11', expiresAt: '2026-09-20T01:00:00Z' };
  const checkout = { productCode: 'example_notes', accountId: 2, checkoutId: 3, provider: 'stripe', providerSessionId: 'cs_test_fixture' };
  const checkoutRule: StagingFaultRule = { ...common, kind: 'checkout-rate-limit', productCode: checkout.productCode,
    accountId: 2, checkoutId: 3, provider: 'stripe', sessionHash: hash(checkout.providerSessionId), retryAfterSeconds: 30 };
  const recoveryRule: StagingFaultRule = { ...common, kind: 'provider-recovery-pause', providerEventId: 7, provider: 'google_play', pauseSeconds: 120 };
  const claim: ProviderEventClaim = { id: 7, attemptRecordId: 10, row: { provider: 'google_play' }, triggeredBy: 'admin',
    attempt: 1, cycle: 1, lease: { token: 'fixture', owner: 'fixture', expiresAt: new Date(now + 120_000) } };
  function fixture(rule: StagingFaultRule = checkoutRule, clock = () => now) {
    const store = sinon.createStubInstance(DurableFaultConsumption);
    store.tryConsume.resolves(true); store.wasConsumed.resolves(true); store.prepare.resolves();
    const logger = { info: sinon.stub(), error: sinon.stub(), warn: sinon.stub(), debug: sinon.stub() };
    const wait = sinon.stub<[number, AbortSignal], Promise<void>>().resolves();
    const subject = new StagingAcceptanceFaults(rule, store, logger, clock, wait);
    return { subject, store, logger, wait };
  }
  describe('prepare', () => {
    it('requires persistent storage initialization', async () => {
      const ctx = fixture(); await ctx.subject.prepare(); expect(ctx.store.prepare.calledOnce).to.equal(true);
    });
  });
  describe('beforeFinalize', () => {
    it('does not throttle if expiry passes while recording consumption', async () => {
      let time = now; const ctx = fixture(checkoutRule, () => time);
      ctx.store.tryConsume.callsFake(async () => { time = now + 3_600_000; return true; });
      await ctx.subject.beforeFinalize(checkout); expect(ctx.logger.info.notCalled).to.equal(true);
    });
    it('returns one HTTP 429 with bounded Retry-After and no session in logs', async () => {
      const ctx = fixture(); ctx.store.tryConsume.onSecondCall().resolves(false);
      const [result] = await Promise.allSettled([ctx.subject.beforeFinalize(checkout)]);
      expect(result?.status).to.equal('rejected');
      if (result?.status !== 'rejected' || !(result.reason instanceof HttpError)) throw new Error('Expected HttpError');
      const response = createResponse(); problem(createRequest(), response, result.reason);
      expect(response.statusCode).to.equal(429); expect(response.getHeader('Retry-After')).to.equal('30');
      expect(response._getJSONData().code).to.equal('billing_rate_limited');
      await ctx.subject.beforeFinalize(checkout);
      expect(ctx.logger.info.calledOnce).to.equal(true);
      expect(JSON.stringify(ctx.logger.info.args)).not.to.contain(checkout.providerSessionId);
      expect(sanitizeLogMetadata(ctx.logger.info.firstCall.args[1])).to.deep.include({ eventId: common.ruleId, outcome: 'throttle-consumed' });
    });
    for (const changes of [{ accountId: 4 }, { productCode: 'other' }, { checkoutId: 4 }, { provider: 'paypal' }, { providerSessionId: 'cs_test_other' }]) {
      it(`does not affect another request ${JSON.stringify(changes)}`, async () => {
        const ctx = fixture(); await ctx.subject.beforeFinalize({ ...checkout, ...changes });
        expect(ctx.store.tryConsume.notCalled).to.equal(true);
      });
    }
    it('cannot throttle a live Stripe checkout even with a matching configured hash', async () => {
      const ctx = fixture({ ...checkoutRule, sessionHash: hash('cs_live_fixture') });
      await ctx.subject.beforeFinalize({ ...checkout, providerSessionId: 'cs_live_fixture' });
      expect(ctx.store.tryConsume.notCalled).to.equal(true);
    });
    it('does not activate after expiry or under a different fault type', async () => {
      const expired = fixture(checkoutRule, () => now + 3_600_000);
      await expired.subject.beforeFinalize(checkout); expect(expired.store.tryConsume.notCalled).to.equal(true);
      const recovery = fixture(recoveryRule); await recovery.subject.beforeFinalize(checkout);
      expect(recovery.store.tryConsume.notCalled).to.equal(true);
    });
  });
  describe('beforeProviderEvent', () => {
    it('does not fail an event if expiry passes while recording consumption', async () => {
      let time = now; const ctx = fixture(recoveryRule, () => time);
      ctx.store.tryConsume.callsFake(async () => { time = now + 3_600_000; return true; });
      await ctx.subject.beforeProviderEvent(claim); expect(ctx.logger.info.notCalled).to.equal(true);
    });
    it('defers only the selected administrator replay once through ordinary failure handling', async () => {
      const ctx = fixture(recoveryRule); ctx.store.tryConsume.onSecondCall().resolves(false);
      const [result] = await Promise.allSettled([ctx.subject.beforeProviderEvent(claim)]);
      expect(result?.status).to.equal('rejected');
      await ctx.subject.beforeProviderEvent(claim);
      expect(ctx.store.tryConsume.firstCall.args).to.deep.equal([common.ruleId, 'defer']);
    });
    for (const changes of [{ id: 8 }, { triggeredBy: 'webhook' }, { triggeredBy: 'recovery' }, { row: { provider: 'stripe' } }]) {
      it(`ignores unmatched event ${JSON.stringify(changes)}`, async () => {
        const ctx = fixture(recoveryRule); await ctx.subject.beforeProviderEvent({ ...claim, ...changes });
        expect(ctx.store.tryConsume.notCalled).to.equal(true);
      });
    }
  });
  describe('beforeJob', () => {
    const selectedJob = () => job({ jobType: 'provider-events.recover', payload: { providerEventRowId: 7 } });
    it('does not announce or enter a pause after consumption outlives expiry', async () => {
      let time = now; const ctx = fixture(recoveryRule, () => time);
      ctx.store.tryConsume.callsFake(async () => { time = now + 3_600_000; return true; });
      await ctx.subject.beforeJob(selectedJob(), new AbortController().signal);
      expect(ctx.wait.notCalled).to.equal(true); expect(ctx.logger.info.notCalled).to.equal(true);
    });
    it('pauses the selected claimed job once and bounds the wait by expiry', async () => {
      const ctx = fixture(recoveryRule, () => now + 3_590_000);
      await ctx.subject.beforeJob(selectedJob(), new AbortController().signal);
      expect(ctx.wait.firstCall.args[0]).to.equal(10_000);
      expect(ctx.store.tryConsume.calledWith(common.ruleId, 'pause')).to.equal(true);
    });
    it('does not pause unrelated work, unarmed recovery, or an already consumed pause', async () => {
      const ctx = fixture(recoveryRule);
      await ctx.subject.beforeJob(job({ jobType: 'provider-events.recover', payload: { providerEventRowId: 8 } }), new AbortController().signal);
      await ctx.subject.beforeJob(job({ jobType: 'other', payload: { providerEventRowId: 7 } }), new AbortController().signal);
      ctx.store.wasConsumed.resolves(false); await ctx.subject.beforeJob(selectedJob(), new AbortController().signal);
      expect(ctx.store.tryConsume.notCalled).to.equal(true);
      ctx.store.wasConsumed.resolves(true); ctx.store.tryConsume.resolves(false);
      await ctx.subject.beforeJob(selectedJob(), new AbortController().signal); expect(ctx.wait.notCalled).to.equal(true);
    });
    it('propagates lease loss during shutdown, never an ordinary retryable error', async () => {
      const ctx = fixture(recoveryRule); const controller = new AbortController(); const lost = new LeaseLostError();
      ctx.wait.callsFake(async () => { controller.abort(lost); throw new Error('AbortError'); });
      const [result] = await Promise.allSettled([ctx.subject.beforeJob(selectedJob(), controller.signal)]);
      expect(result?.status).to.equal('rejected'); if (result?.status === 'rejected') expect(result.reason).to.equal(lost);
      expect(ctx.logger.info.calledOnce).to.equal(true);
    });
    it('does not consume a pause after losing ownership', async () => {
      const ctx = fixture(recoveryRule); const controller = new AbortController(); controller.abort(new LeaseLostError());
      await Promise.allSettled([ctx.subject.beforeJob(selectedJob(), controller.signal)]);
      expect(ctx.store.tryConsume.notCalled).to.equal(true);
    });
  });
});
function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
