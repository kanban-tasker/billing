import { expect } from 'chai';
import sinon from 'sinon';
import { UsageOutboxService } from '../../../../../src/modules/usage/application/UsageOutboxService.js';
import { UsageExportError } from '../../../../../src/modules/usage/domain/UsageExportError.js';
import type { UsageRepository } from '../../../../../src/modules/usage/domain/UsageRepository.js';
import type { UsageExportClaim } from '../../../../../src/modules/usage/domain/UsageExportClaim.js';

function fixture() {
  const row = { outbox: { id: 1, attempts: 1 }, event: { id: 'stable-event' } } as UsageExportClaim;
  const usage = {
    claimOutbox: sinon.stub().resolves([]).onFirstCall().resolves([row]),
    renewOutbox: sinon.stub().resolves(true),
    markOutboxExported: sinon.stub().resolves(true),
    markOutboxFailed: sinon.stub().resolves(true)
  };
  const sink = { sink: 'metronome' as const, exportEvent: sinon.stub().resolves() };
  const logger = { info() {}, warn: sinon.stub(), error() {}, debug() {} };
  const service = new UsageOutboxService(usage as unknown as UsageRepository, sink, {
    enabled: true,
    defaultMeter: 'credits',
    reservationTtlSeconds: 300,
    metronomeIngestBatchSize: 5,
    metronomeFlushIntervalMs: 5000,
    retryBackoffMs: 5000
  }, logger, { durationMs: 120000, renewalMs: 30000 });
  return { row, usage, sink, logger, service };
}

describe('UsageOutboxService', () => {
  afterEach(() => sinon.restore());

  describe('exportDue', () => {
    it('stops after rejected stale completion without changing the newer attempt', async () => {
      const { service, usage, sink } = fixture();
      usage.markOutboxExported.resolves(false);
      expect(await service.exportDue()).to.deep.equal({ exported: 0, failed: 1 });
      expect(usage.claimOutbox.calledOnce).to.equal(true);
      expect(usage.claimOutbox.firstCall.args[1]).to.equal(1);
      expect(sink.exportEvent.firstCall.args[0].id).to.equal('stable-event');
      expect(usage.markOutboxFailed.notCalled).to.equal(true);
    });

    it('does not send when renewal rejects ownership', async () => {
      const { service, usage, sink } = fixture();
      usage.renewOutbox.resolves(false);
      await service.exportDue();
      expect(sink.exportEvent.notCalled).to.equal(true);
      expect(usage.markOutboxFailed.notCalled).to.equal(true);
      expect(usage.claimOutbox.calledOnce).to.equal(true);
    });

    it('coalesces overlapping sweeps and stops new claims during drain', async () => {
      const { service, usage, sink } = fixture();
      let finish!: () => void;
      sink.exportEvent.returns(new Promise<void>((resolve) => { finish = resolve; }));
      const first = service.exportDue();
      const second = service.exportDue();
      expect(first).to.equal(second);
      await new Promise((resolve) => setImmediate(resolve));
      service.stop();
      finish();
      expect(await first).to.deep.equal({ exported: 1, failed: 0 });
      expect(usage.claimOutbox.calledOnce).to.equal(true);
      expect(await service.exportDue()).to.deep.equal({ exported: 0, failed: 0 });
    });

    it('propagates shutdown cancellation without marking an uncertain call exported', async () => {
      const { service, usage, sink } = fixture();
      sink.exportEvent.callsFake(async (_event, signal: AbortSignal) => {
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });
      const run = service.exportDue();
      await new Promise((resolve) => setImmediate(resolve));
      service.abort();
      await run;
      expect(usage.markOutboxExported.notCalled).to.equal(true);
      expect(usage.claimOutbox.calledOnce).to.equal(true);
    });

    it('respects a sweep deadline even when its batch has more rows', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['Date'] });
      const { service, usage, sink, row } = fixture();
      usage.claimOutbox.resetBehavior();
      usage.claimOutbox.resolves([row]);
      sink.exportEvent.callsFake(async () => { clock.tick(15_001); });
      expect(await service.exportDue()).to.deep.equal({ exported: 2, failed: 0 });
      expect(usage.claimOutbox.calledTwice).to.equal(true);
    });

    for (const retryable of [true, false]) {
      it(`persists provider retry classification ${retryable} and Retry-After`, async () => {
        const { service, usage, sink } = fixture();
        const started = Date.now();
        sink.exportEvent.rejects(new UsageExportError(retryable, 60_000));
        await service.exportDue();
        expect(usage.markOutboxFailed.firstCall.args[2]).to.equal(retryable);
        expect(usage.markOutboxFailed.firstCall.args[3].getTime()).to.be.at.least(started + 60_000);
        expect(usage.markOutboxExported.notCalled).to.equal(true);
      });
    }
  });

  describe('poll', () => {
    it('drains without a queued export job and preserves the configured poll interval', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['Date'] });
      const { service, usage } = fixture();
      await service.poll();
      expect(usage.markOutboxExported.calledOnce).to.equal(true);
      const claims = usage.claimOutbox.callCount;
      await service.poll();
      expect(usage.claimOutbox.callCount).to.equal(claims);
      clock.tick(5000);
      await service.poll();
      expect(usage.claimOutbox.callCount).to.equal(claims + 1);
    });
  });
});
