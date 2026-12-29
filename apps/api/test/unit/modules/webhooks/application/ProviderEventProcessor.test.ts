import { expect } from 'chai';
import { AppleRenewalPending } from '../../../../../src/modules/apple/application/AppleRenewalPending.js';
import sinon from 'sinon';
import { ProviderEventProcessor } from '../../../../../src/modules/webhooks/application/ProviderEventProcessor.js';
import { ProviderEventExecutionContextImpl } from '../../../../../src/modules/webhooks/infrastructure/ProviderEventExecutionContextImpl.js';
import type { ProviderEventRepository } from '../../../../../src/modules/webhooks/domain/ProviderEventRepository.js';
import { GooglePlayPublisherError } from '../../../../../src/modules/google-play/domain/GooglePlayPublisher.js';
import type { ProviderEventCheckpoint } from '../../../../../src/modules/webhooks/domain/ProviderEventCheckpoint.js';
import { HttpError } from '../../../../../src/http/errors.js';

describe('ProviderEventProcessor', () => {
  function fixture(provider = 'stripe', checkpoint?: ProviderEventCheckpoint) {
    const row = { id: 1, provider, event_type: 'test', processing_status: 'received', recovery_enabled: true, recovery_attempts: 0, recovery_max_attempts: 5 };
    const claim = { id: 1, attemptRecordId: 1, row, triggeredBy: 'webhook', attempt: 1, cycle: 0, lease: { token: 'a', owner: 'a', expiresAt: new Date(Date.now() + 120_000) } };
    const repository = { findById: sinon.stub().resolves(row), claim: sinon.stub().resolves(claim), renew: sinon.stub().resolves(true), finish: sinon.stub().resolves(true) };
    const processor = new ProviderEventProcessor(repository as unknown as ProviderEventRepository, { durationMs: 120_000, renewalMs: 30_000 }, new ProviderEventExecutionContextImpl(), undefined, checkpoint);
    return { processor, repository, row };
  }
  it('records an early Sandbox renewal for later delivery without spending a retry attempt', async () => {
    const { processor, repository } = fixture('apple');
    const pending = new AppleRenewalPending(49_123);
    const operation = sinon.stub().rejects(pending);
    await processor.process(1, 'apple', 'webhook', operation);
    const args = repository.finish.firstCall.args;
    expect(args[1]).to.equal('deferred');
    expect(args[2]).to.deep.equal({ outcome: 'waiting-for-period' });
    expect(args[4].retryAfterMs).to.equal(50_000);
    repository.finish.resolves(false);
    expect(await processor.process(1, 'apple', 'webhook', operation).catch(error => error)).to.equal(pending);
  });
  it('schedules a future Apple renewal at the boundary without extending the client wait', async () => {
    const { processor, repository } = fixture('apple');
    const pending = new AppleRenewalPending(120_020);
    expect(pending.retryAfterSeconds).to.equal(60);
    await processor.process(1, 'apple', 'webhook', sinon.stub().rejects(pending));
    expect(repository.finish.firstCall.args[1]).to.equal('deferred');
    expect(repository.finish.firstCall.args[4].retryAfterMs).to.equal(121_000);
  });
  it('does not reclassify unrelated Apple failures as pending renewals', async () => {
    const { processor, repository } = fixture('apple');
    const failure = new HttpError(503, 'Unavailable', 'Retry later', 'apple_recovery_preflight_unavailable', 5);
    await processor.process(1, 'apple', 'webhook', sinon.stub().rejects(failure));
    expect(repository.finish.firstCall.args[1]).to.equal('failed');
  });
  it('does not execute after initial ownership validation fails', async () => {
    const { processor, repository } = fixture(); repository.renew.resolves(false);
    const operation = sinon.stub().resolves(); await processor.process(1, 'stripe', 'recovery', operation);
    expect(operation.notCalled).to.equal(true); expect(repository.finish.notCalled).to.equal(true);
  });
  it('does not let administrator replay bypass an active claim', async () => {
    const { processor, repository } = fixture(); repository.claim.resolves(undefined);
    const operation = sinon.stub().resolves();
    expect((await Promise.allSettled([processor.process(1, 'stripe', 'admin', operation)]))[0]?.status).to.equal('rejected');
    expect(operation.notCalled).to.equal(true); expect(repository.claim.calledWith(1, 'admin', true)).to.equal(true);
  });
  describe('process', () => {
    it('records checkpoint failure through ordinary retryable recovery after obtaining ownership', async () => {
      const checkpoint = { beforeProviderEvent: sinon.stub().rejects(new HttpError(503, 'Unavailable', 'Fixture', 'acceptance_recovery_checkpoint')) };
      const ctx = fixture('google_play', checkpoint); const operation = sinon.stub().resolves();
      await ctx.processor.process(1, 'google_play', 'admin', operation);
      expect(ctx.repository.renew.calledBefore(checkpoint.beforeProviderEvent)).to.equal(true);
      expect(operation.notCalled).to.equal(true);
      expect(ctx.repository.finish.firstCall.args[1]).to.equal('failed');
      expect(ctx.repository.finish.firstCall.args[4].terminal).to.equal(false);
    });
    it('retries an Apple reversal after pending deletion settles without acknowledging a failed effect', async () => {
      const {processor,repository} = fixture('apple');
      const pending = new HttpError(503,'Deletion pending','Fixture','apple_account_deletion_pending',5);
      const operation = sinon.stub().rejects(pending);
      await processor.process(1,'apple','recovery',operation);
      expect(repository.finish.firstCall.args[1]).equal('failed');
      expect(repository.finish.firstCall.args[3]).equal(pending);
      expect(repository.finish.firstCall.args[4].terminal).equal(false);
      operation.resolves({outcome:'lifecycle_updated'});
      await processor.process(1,'apple','recovery',operation);
      expect(repository.finish.lastCall.args[1]).equal('processed');
      expect(operation.callCount).equal(2);
    });
    it('does not consume a checkpoint when initial lease validation fails', async () => {
      const checkpoint = { beforeProviderEvent: sinon.stub().resolves() }; const ctx = fixture('stripe', checkpoint);
      ctx.repository.renew.resolves(false);
      await ctx.processor.process(1, 'stripe', 'admin', async () => undefined);
      expect(checkpoint.beforeProviderEvent.notCalled).to.equal(true);
    });
    for (const provider of ['stripe', 'apple', 'paypal']) {
      for (const source of ['webhook', 'webhook.retry']) {
        it(`accepts durably recoverable ${provider} ${source} contention without executing twice`, async () => {
          const { processor, repository, row } = fixture(provider);
          row.processing_status = 'processing'; repository.claim.resolves(undefined);
          const operation = sinon.stub().resolves();
          await processor.process(1, provider, source, operation, true);
          expect(operation.notCalled).to.equal(true); expect(repository.finish.notCalled).to.equal(true);
        });
      }
    }
    for (const source of ['admin', 'admin.bulk', 'recovery']) {
      it(`keeps ${source} ownership contention retryable`, async () => {
        const { processor, repository } = fixture(); repository.claim.resolves(undefined);
        const operation = sinon.stub().resolves();
        const [result] = await Promise.allSettled([processor.process(1, 'stripe', source, operation)]);
        expect(result?.status).to.equal('rejected');
        if (result?.status === 'rejected') expect(result.reason.code).to.equal('provider_event_busy');
        expect(operation.notCalled).to.equal(true);
      });
    }
    it('does not acknowledge an excluded legacy event as recoverable', async () => {
      const { processor, repository, row } = fixture();
      row.recovery_enabled = false; repository.claim.resolves(undefined);
      const [result] = await Promise.allSettled([processor.process(1, 'stripe', 'webhook.retry', async () => undefined, true)]);
      expect(result?.status).to.equal('rejected');
    });
  });
  it('preserves permanent Google publisher failures as operator-only recovery', async () => {
    const { processor, repository } = fixture('google_play');
    await processor.process(1, 'google_play', 'recovery', async () => { throw new GooglePlayPublisherError('fixture', 'denied', false); });
    expect(repository.finish.firstCall.args[4].terminal).to.equal(true);
  });
  it('preserves Google retry-after timing for transient failures', async () => {
    const { processor, repository } = fixture('google_play');
    await processor.process(1, 'google_play', 'recovery', async () => { throw new GooglePlayPublisherError('fixture', 'busy', true, 60_000); });
    expect(repository.finish.firstCall.args[4]).to.deep.equal({ terminal: false, retryAfterMs: 60_000 });
  });
});
