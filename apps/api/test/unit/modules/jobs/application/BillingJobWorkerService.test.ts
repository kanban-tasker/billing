import { expect } from 'chai';
import sinon from 'sinon';
import { BillingJobWorkerService } from '../../../../../src/modules/jobs/application/BillingJobWorkerService.js';
import { GooglePlayPublisherError } from '../../../../../src/modules/google-play/domain/GooglePlayPublisher.js';
import { HttpError } from '../../../../../src/http/errors.js';
import { job } from '../../../helpers/job.js';
import { ReconciliationService } from '../../../../../src/modules/reconciliation/application/ReconciliationService.js';
import { CheckoutMaintenanceService } from '../../../../../src/modules/checkout-maintenance/application/CheckoutMaintenanceService.js';
import { ProductEventService } from '../../../../../src/modules/product-events/application/ProductEventService.js';
import { UsageService } from '../../../../../src/modules/usage/application/UsageService.js';
import { UsageOutboxService } from '../../../../../src/modules/usage/application/UsageOutboxService.js';
import type { JobQueue } from '../../../../../src/modules/jobs/domain/JobQueue.js';
import { AccountDeletionJobService } from '../../../../../src/modules/accounts/application/AccountDeletionJobService.js';

describe('BillingJobWorkerService', () => {
  afterEach(() => sinon.restore());

  describe('drain', () => {
    it('aborts a checkpoint without completing or failing the durably claimed job', async () => {
      const jobs = { claimDue: sinon.stub().resolves([job()]), renew: sinon.stub().resolves(true),
        complete: sinon.stub().resolves(true), fail: sinon.stub().resolves(true), defer: sinon.stub().resolves(true),
        enqueue: sinon.stub(), list: sinon.stub() } satisfies JobQueue;
      const reconciliation = sinon.createStubInstance(ReconciliationService);
      const productEvents = sinon.createStubInstance(ProductEventService);
      let entered!: () => void; const ready = new Promise<void>(resolve => { entered = resolve; });
      const checkpoint = { beforeJob: sinon.stub().callsFake(async (_job, signal: AbortSignal) => {
        expect(jobs.renew.calledOnce).to.equal(true); entered();
        await new Promise<void>((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
      }) };
      const worker = new BillingJobWorkerService(jobs, reconciliation, sinon.createStubInstance(CheckoutMaintenanceService),
        productEvents, sinon.createStubInstance(UsageService), sinon.createStubInstance(UsageOutboxService),
        { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub() },
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, checkpoint);
      const ticking = worker.tickOnce(); await ready; await worker.drain(1); await ticking;
      expect(reconciliation.run.notCalled).to.equal(true);
      expect(jobs.complete.notCalled).to.equal(true); expect(jobs.fail.notCalled).to.equal(true);
      expect(jobs.defer.notCalled).to.equal(true);
    });
    it('waits for sibling jobs when one claimed job fails during shutdown', async () => {
      let finishSibling!: () => void;
      const sibling = new Promise<void>(resolve => { finishSibling = resolve; });
      const jobs = {
        claimDue: sinon.stub().resolves([job({ jobId: 'fails', jobType: 'unknown.job' }), job({ jobId: 'running', jobType: 'reconciliation.run' })]),
        renew: sinon.stub().resolves(true), fail: sinon.stub().rejects(new Error('fixture persistence failure')), complete: sinon.stub().resolves(true)
      };
      const productEvents = { stop: sinon.stub(), abort: sinon.stub() };
      const worker = new BillingJobWorkerService(jobs as any, { run: () => sibling } as any, {} as any, productEvents as any, {} as any, { stop: sinon.stub() } as any, { error: sinon.stub() } as any);
      const outcome = Promise.allSettled([worker.tickOnce()]);
      await new Promise(resolve => setImmediate(resolve));
      let drained = false;
      const draining = worker.drain(1000).then(() => { drained = true; });
      await new Promise(resolve => setImmediate(resolve));
      expect(drained).to.equal(false);
      finishSibling();
      await draining;
      expect((await outcome)[0]?.status).to.equal('rejected');
      expect(jobs.complete.calledOnce).to.equal(true);
    });
    it('finishes shutdown when an active tick rejects', async () => {
      let rejectClaim!: (error: Error) => void;
      const jobs = { claimDue: sinon.stub().returns(new Promise((_resolve, reject) => { rejectClaim = reject; })) };
      const productEvents = { stop: sinon.stub(), abort: sinon.stub() };
      const logger = { error: sinon.stub() };
      const worker = new BillingJobWorkerService(jobs as any, {} as any, {} as any, productEvents as any, {} as any, { stop: sinon.stub() } as any, logger as any);
      const tick = worker.tickOnce();
      const outcome = Promise.allSettled([tick]);
      await Promise.resolve();
      const draining = worker.drain(1000);
      rejectClaim(new Error('fixture claim failure'));
      await draining;
      expect((await outcome)[0]?.status).to.equal('rejected');
      expect(logger.error.calledOnce).to.equal(true);
      expect(productEvents.stop.calledOnce).to.equal(true);
    });
  });

  describe('tick', () => {
    for (const [recorded, loggingThrows] of [[true, false], [false, false], [true, true]]) {
      it(`logs only an owned failure without changing retries (recorded=${recorded}, throws=${loggingThrows})`, async () => {
        const jobs = {
          claimDue: sinon.stub().resolves([job({ jobType: 'reconciliation.run' })]),
          renew: sinon.stub().resolves(true),
          complete: sinon.stub().resolves(true),
          fail: sinon.stub().resolves(recorded),
          defer: sinon.stub().resolves(true),
          enqueue: sinon.stub(),
          list: sinon.stub()
        } satisfies JobQueue;
        const reconciliation = sinon.createStubInstance(ReconciliationService);
        reconciliation.run.rejects(new Error('sensitive provider response must not be exported'));
        const logger = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub() };
        if (loggingThrows) logger.error.throws(new Error('telemetry unavailable'));
        const worker = new BillingJobWorkerService(jobs, reconciliation,
          sinon.createStubInstance(CheckoutMaintenanceService), sinon.createStubInstance(ProductEventService),
          sinon.createStubInstance(UsageService), sinon.createStubInstance(UsageOutboxService), logger);

        await worker.tickOnce();

        sinon.assert.calledOnce(jobs.fail);
        expect(logger.error.callCount).to.equal(recorded ? 1 : 0);
        if (recorded) {
          sinon.assert.calledOnceWithExactly(logger.error, 'Billing job failure recorded.', {
            workerName: 'billing-job-worker', operation: 'job-processing', outcome: 'retrying',
            jobRecordId: 1, jobType: 'reconciliation.run', attemptCount: 0,
            errorType: 'Error', errorCode: 'operation_failed'
          });
        }
      });
    }
    it('runs rate-limit maintenance only through a durably claimed job', async () => {
      const jobs = { claimDue: sinon.stub().resolves([job({ jobType: 'rate-limits.cleanup' })]),
        renew: sinon.stub().resolves(true), complete: sinon.stub().resolves(true),
        fail: sinon.stub().resolves(true), defer: sinon.stub().resolves(true), enqueue: sinon.stub(), list: sinon.stub() } satisfies JobQueue;
      const cleanup = { cleanup: sinon.stub().resolves() };
      const worker = new BillingJobWorkerService(jobs, sinon.createStubInstance(ReconciliationService),
        sinon.createStubInstance(CheckoutMaintenanceService), sinon.createStubInstance(ProductEventService),
        sinon.createStubInstance(UsageService), sinon.createStubInstance(UsageOutboxService),
        { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub() },
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, cleanup);
      await worker.tickOnce();
      expect(cleanup.cleanup.calledOnce).to.equal(true);
      expect(cleanup.cleanup.firstCall.args[0]).to.be.instanceOf(AbortSignal);
      expect(jobs.renew.calledOnce).to.equal(true);
      expect(jobs.complete.calledOnce).to.equal(true);
      expect(jobs.fail.notCalled).to.equal(true);
    });
    it('defers bounded deletion continuation with its cooldown without consuming failure attempts', async () => {
      const identity = { productCode: 'notesx', accountId: 'one', operationId: 'delete-one' };

      const jobs = {
        claimDue: sinon.stub().resolves([job({ jobType: 'account-deletion.recover', payload: identity })]),
        renew: sinon.stub().resolves(true),
        complete: sinon.stub().resolves(true),
        fail: sinon.stub().resolves(true),
        defer: sinon.stub().resolves(true),
        enqueue: sinon.stub(),
        list: sinon.stub()
      } satisfies JobQueue;

      const deletion = sinon.createStubInstance(AccountDeletionJobService);

      deletion.process.rejects(new HttpError(409, 'Conflict', 'Later batch', 'account_deletion_in_progress', 30));

      const worker = new BillingJobWorkerService(jobs, sinon.createStubInstance(ReconciliationService),
        sinon.createStubInstance(CheckoutMaintenanceService), sinon.createStubInstance(ProductEventService),
        sinon.createStubInstance(UsageService), sinon.createStubInstance(UsageOutboxService),
        { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub() },
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, deletion);

      const before = Date.now();

      await worker.tickOnce();

      sinon.assert.calledOnce(deletion.process);
      expect(deletion.process.firstCall.args[0]).deep.equal(identity);
      sinon.assert.calledOnce(jobs.defer);
      expect(jobs.defer.firstCall.args[1].getTime()).at.least(before + 30_000);
      sinon.assert.notCalled(jobs.fail);
      sinon.assert.notCalled(jobs.complete);
    });

    it('completes supported jobs and fails unsupported jobs', async () => {
      const jobs = {
        claimDue: sinon.stub().onFirstCall().resolves([
          job({ jobId: 'job-ok', jobType: 'reconciliation.run', payload: { provider: 'paypal' } })
        ]).onSecondCall().resolves([
          job({ jobId: 'job-bad', jobType: 'unknown.job' })
        ]),
        complete: sinon.stub().resolves(true),
        renew: sinon.stub().resolves(true),
        fail: sinon.stub().resolves()
      };
      const reconciliation = { run: sinon.stub().resolves({}) };
      const checkoutMaintenance = { markExpiredCandidates: sinon.stub().resolves(0) };
      const productEvents = { deliverDue: sinon.stub().resolves(0) };
      const usage = { expireStaleReservations: sinon.stub().resolves(0) };
      const usageOutbox = { poll: sinon.stub().resolves(), exportDue: sinon.stub().resolves(0) };
      const logger = { error: sinon.stub() };
      const worker = new BillingJobWorkerService(jobs as any, reconciliation as any, checkoutMaintenance as any, productEvents as any, usage as any, usageOutbox as any, logger as any);

      await (worker as any).tick();
      await (worker as any).tick();

      expect(reconciliation.run.calledWith({ provider: 'paypal', repair: false })).to.equal(true);
      expect(jobs.complete.calledWith(sinon.match({ jobId: 'job-ok' }))).to.equal(true);
      expect(jobs.fail.calledWith(sinon.match({ jobId: 'job-bad' }))).to.equal(true);
    });

    it('processes usage maintenance jobs', async () => {
      const jobs = {
        claimDue: sinon.stub().resolves([
          job({ jobId: 'job-expire', jobType: 'usage.reservations.expire' }),
          job({ jobId: 'job-export', jobType: 'usage.outbox.export' })
        ]),
        complete: sinon.stub().resolves(true),
        renew: sinon.stub().resolves(true),
        fail: sinon.stub().resolves()
      };
      const reconciliation = { run: sinon.stub().resolves({}) };
      const checkoutMaintenance = { markExpiredCandidates: sinon.stub().resolves(0) };
      const productEvents = { deliverDue: sinon.stub().resolves(0) };
      const usage = { expireStaleReservations: sinon.stub().resolves(2) };
      const usageOutbox = { poll: sinon.stub().resolves(), exportDue: sinon.stub().resolves(3) };
      const logger = { error: sinon.stub() };
      const worker = new BillingJobWorkerService(jobs as any, reconciliation as any, checkoutMaintenance as any, productEvents as any, usage as any, usageOutbox as any, logger as any);

      await worker.tickOnce();

      expect(usage.expireStaleReservations.calledOnce).to.equal(true);
      expect(usageOutbox.exportDue.calledOnce).to.equal(true);
      expect(jobs.complete.calledWith(sinon.match({ jobId: 'job-expire' }))).to.equal(true);
      expect(jobs.complete.calledWith(sinon.match({ jobId: 'job-export' }))).to.equal(true);
    });

    it('sweeps durable product-event deliveries even when no wake-up job exists', async () => {
      const jobs = {
        claimDue: sinon.stub().resolves([]),
        complete: sinon.stub().resolves(true),
        renew: sinon.stub().resolves(true),
        fail: sinon.stub().resolves()
      };
      const productEvents = { deliverDue: sinon.stub().resolves(1) };
      const worker = new BillingJobWorkerService(
        jobs as any,
        { run: sinon.stub().resolves({}) } as any,
        { markExpiredCandidates: sinon.stub().resolves(0) } as any,
        productEvents as any,
        { expireStaleReservations: sinon.stub().resolves(0) } as any,
        { poll: sinon.stub().resolves(), exportDue: sinon.stub().resolves(0) } as any,
        { error: sinon.stub() } as any
      );

      await worker.tickOnce();

      expect(productEvents.deliverDue.calledOnce).to.equal(true);
      expect(jobs.complete.notCalled).to.equal(true);
    });

    it('uses wake-up jobs as hints and sweeps product-event deliveries once per tick', async () => {
      const jobs = {
        claimDue: sinon.stub().resolves([
          job({ jobId: 'event-wakeup-1', jobType: 'product-events.deliver' }),
          job({ jobId: 'event-wakeup-2', jobType: 'product-events.deliver' })
        ]),
        complete: sinon.stub().resolves(true),
        renew: sinon.stub().resolves(true),
        fail: sinon.stub().resolves()
      };
      const productEvents = { deliverDue: sinon.stub().resolves(2) };
      const worker = new BillingJobWorkerService(
        jobs as any,
        { run: sinon.stub().resolves({}) } as any,
        { markExpiredCandidates: sinon.stub().resolves(0) } as any,
        productEvents as any,
        { expireStaleReservations: sinon.stub().resolves(0) } as any,
        { poll: sinon.stub().resolves(), exportDue: sinon.stub().resolves(0) } as any,
        { error: sinon.stub() } as any
      );

      await worker.tickOnce();

      expect(productEvents.deliverDue.calledOnce).to.equal(true);
      expect(jobs.complete.calledTwice).to.equal(true);
      expect(jobs.fail.notCalled).to.equal(true);
    });

    it('honors Google Retry-After guidance and permanently fails configuration errors', async () => {
      sinon.stub(Math, 'random').returns(0);
      const jobs = {
        claimDue: sinon.stub().onFirstCall().resolves([
          job({ jobId: 'play-retry', jobType: 'google-play.reconcile', attempts: 2 })
        ]).onSecondCall().resolves([
          job({ jobId: 'play-config', jobType: 'google-play.reconcile', attempts: 1 })
        ]),
        complete: sinon.stub().resolves(true),
        renew: sinon.stub().resolves(true),
        fail: sinon.stub().resolves(true)
      };
      const googlePlayReconciliation = {
        reconcileDue: sinon.stub()
          .onFirstCall().rejects(new GooglePlayPublisherError('Publisher throttled.', 'publisher_http_429', true, 60_000))
          .onSecondCall().rejects(new GooglePlayPublisherError('Publisher is forbidden.', 'publisher_configuration_error', false)),
        recoverFinalizations: sinon.stub().resolves()
      };
      const logger = { error: sinon.stub() };
      const worker = new BillingJobWorkerService(
        jobs as any,
        { run: sinon.stub().resolves({}) } as any,
        { markExpiredCandidates: sinon.stub().resolves(0) } as any,
        { deliverDue: sinon.stub().resolves(0) } as any,
        { expireStaleReservations: sinon.stub().resolves(0) } as any,
        { poll: sinon.stub().resolves(), exportDue: sinon.stub().resolves(0) } as any,
        logger as any,
        undefined,
        googlePlayReconciliation as any
      );
      const startedAt = Date.now();

      await worker.tickOnce();
      await worker.tickOnce();

      const retryAt = jobs.fail.firstCall.args[2] as Date;
      expect(retryAt.getTime()).to.be.at.least(startedAt + 60_000);
      expect(jobs.fail.firstCall.args[3]).to.equal(false);
      expect(jobs.fail.secondCall.args[3]).to.equal(true);
      expect(logger.error.calledWithMatch('Billing job failure recorded.', { outcome: 'terminal-failure' })).to.equal(true);
      expect(googlePlayReconciliation.recoverFinalizations.calledTwice).to.equal(true);
    });

    it('defers a busy Google Play token without recording an operational failure', async () => {
      sinon.stub(Math, 'random').returns(0);
      const jobs = {
        claimDue: sinon.stub().resolves([
          job({ jobId: 'play-busy', jobType: 'google-play.reconcile', attempts: 1 })
        ]),
        complete: sinon.stub().resolves(true),
        renew: sinon.stub().resolves(true),
        defer: sinon.stub().resolves(),
        fail: sinon.stub().resolves()
      };
      const googlePlayReconciliation = {
        reconcileDue: sinon.stub().rejects(new HttpError(
          503,
          'Service Unavailable',
          'Purchase is being processed.',
          'google_play_operation_busy'
        )),
        recoverFinalizations: sinon.stub().resolves()
      };
      const logger = { info: sinon.stub(), error: sinon.stub() };
      const startedAt = Date.now();
      const worker = new BillingJobWorkerService(
        jobs as any,
        { run: sinon.stub().resolves({}) } as any,
        { markExpiredCandidates: sinon.stub().resolves(0) } as any,
        { deliverDue: sinon.stub().resolves(0) } as any,
        { expireStaleReservations: sinon.stub().resolves(0) } as any,
        { poll: sinon.stub().resolves(), exportDue: sinon.stub().resolves(0) } as any,
        logger as any,
        undefined,
        googlePlayReconciliation as any
      );

      await worker.tickOnce();

      expect(jobs.defer.calledOnce).to.equal(true);
      expect(jobs.defer.firstCall.args[0].jobId).to.equal('play-busy');
      expect((jobs.defer.firstCall.args[1] as Date).getTime()).to.be.at.least(startedAt + 5_000);
      expect(jobs.fail.notCalled).to.equal(true);
      expect(logger.info.calledWithMatch(
        'Billing job deferred because processing ownership is unavailable.',
        { outcome: 'deferred', reason: 'token-contention' }
      )).to.equal(true);
      expect(googlePlayReconciliation.recoverFinalizations.calledOnce).to.equal(true);
    });
  });
});
