import { expect } from 'chai';
import type { Knex } from 'knex';
import { configService } from '../../src/config.js';
import { createContainer } from '../../src/di/inversify.config.js';
import { TYPES } from '../../src/di/types.js';
import { AppleRenewalPending } from '../../src/modules/apple/application/AppleRenewalPending.js';
import { AppleReconciliationService } from '../../src/modules/apple/application/AppleReconciliationService.js';
import { AppleStatusQueueDao } from '../../src/modules/apple/infrastructure/persistence/AppleStatusQueueDao.js';
import type { AppleStatusTarget } from '../../src/modules/apple/domain/AppleStatusQueue.js';
import type { BillingJobWorkerService } from '../../src/modules/jobs/application/BillingJobWorkerService.js';
import { JobDao } from '../../src/modules/jobs/infrastructure/persistence/JobDao.js';
import type { BillingSchedulerService } from '../../src/modules/scheduler/application/BillingSchedulerService.js';
import { ScheduleDao } from '../../src/modules/scheduler/infrastructure/persistence/ScheduleDao.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

const name = configService.getString('jobs.queue.name');

const statusJob = { job_type: 'apple.subscription-status' };
const before = (minutes: number) => new Date(Date.now() - minutes * 60_000);

async function seed(db: Knex) {
  await db('billing_products').insert({ product_code: 'example', name: 'Example' });
  await db('billing_accounts').insert({
    id: 52, product_code: 'example', external_account_id: 'example', external_account_type: 'user'
  });
  const row = { product_code: 'example', billing_account_id: 52, provider: 'apple', plan_code: 'paid',
    provider_environment: 'sandbox', status: 'active', current_period_start: before(180), current_period_end: before(1) };
  await db('billing_subscriptions').insert([
    { ...row, id: 51, provider_subscription_id: 'first-secret-chain' },
    { ...row, id: 52, provider_subscription_id: 'other-scope', provider_environment: 'production' },
    { ...row, id: 53, provider_subscription_id: 'irrelevant', provider: 'stripe' },
    { ...row, id: 54, provider_subscription_id: 'expired', status: 'canceled', current_period_end: before(70) }
  ]);
}

for (const driver of ['sqlite', 'pg'] as const) {
  (driver === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)(
    'Scheduled Apple observation on ' + driver, function () {
      this.timeout(60_000);
      it('delivers a bounded sweep through the worker, retries outages and never changes access on failure', async () => {
        const { first: db, cleanup } = await disposableDatabase(driver, process.env.INTEGRITY_DATABASE_URL);
        try {
          await seed(db);
          const initial = await db('billing_subscriptions').orderBy('id');
          const container = createContainer();
          await container.unbind(TYPES.Knex);
          container.bind(TYPES.Knex).toConstantValue(db);
          const scheduler = container.get<BillingSchedulerService>(TYPES.BillingSchedulerService);
          await scheduler.configure({ apple: { enabled: true, intervalMinutes: 1 } });
          const slot = new AppleStatusQueueDao(db, name);
          const seen: AppleStatusTarget[] = [];
          const settings = { enabled: true, staging: true, mode: 'dual', enforceTestPurchases: true, batchSize: 1 };
          const service = new AppleReconciliationService(slot, {
            async reconcileSubscription(target) {
              seen.push(target);
              if (seen.length <= 3) throw new Error('outage for first-secret-chain');
              if (seen.length === 4) throw new AppleRenewalPending(27_000);
              return { outcome: 'expired' };
            }
          }, settings, container.get(TYPES.LoggerService));
          await container.unbind(TYPES.AppleReconciliationService);
          container.bind(TYPES.AppleReconciliationService).toConstantValue(service);
          const worker = container.get<BillingJobWorkerService>(TYPES.BillingJobWorkerService);
          await db('billing_schedules').update({ next_due_at: before(1) });
          const schedule = { name: 'apple-subscription-reconcile', jobType: 'apple.reconcile',
            payload: {}, enabled: true, intervalMs: 60000 };
          expect(await new ScheduleDao(db).enqueueDue(name, [schedule])).equal(1);
          await worker.tickOnce();
          const jobs = () => db('billing_jobs').where(statusJob);
          expect(await jobs()).length(1);
          expect(await jobs().first()).include({ status: 'queued', attempts: 0 });
          for (let i = 1; i <= 3; i++) {
            await worker.tickOnce();
            const job = await jobs().first();
            expect(job).include({ attempts: i, status: i === 3 ? 'failed' : 'queued' });
            expect(JSON.stringify(job)).not.contain('secret-chain');
            expect(await slot.schedule(['sandbox'], 10)).equal(0);
            await jobs().update({ run_after: before(1) });
          }
          expect(await db('billing_subscriptions').orderBy('id')).deep.equal(initial);
          await jobs().update({ updated_at: before(16) });
          await service.enqueueDue(new AbortController().signal);
          const pendingAt = Date.now();
          await worker.tickOnce();
          const pending = await jobs().first();
          expect(pending).include({ status: 'queued', attempts: 0 });
          expect(new Date(pending.run_after).getTime()).at.least(pendingAt + 27_000);
          expect(await slot.schedule(['sandbox'], 10)).equal(0);
          await jobs().update({ run_after: before(1) });
          await worker.tickOnce();
          expect(await jobs()).length(1);
          expect(await jobs().first()).include({ status: 'completed', attempts: 1, last_error: null });
          expect(seen).length(5);
          for (const call of seen) expect(call).deep.equal({ productCode: 'example', billingAccountId: 52,
            environment: 'sandbox', chainId: 'first-secret-chain' });
          expect(await slot.schedule(['sandbox'], 10)).equal(0);
          await jobs().update({ updated_at: before(2) });
          expect(await slot.schedule(['sandbox'], 10)).equal(1); // checked just before expiry
          await db('billing_accounts').update({ deletion_requested_at: before(1) });
          await worker.tickOnce();
          expect(seen).length(5);
          expect(await jobs().first()).include({ status: 'completed' });
        } finally {
          await cleanup();
        }
      });

      it('backs off completed historical Sandbox checks without skipping expiry or new periods', async () => {
        const { first: db, cleanup } = await disposableDatabase(driver, process.env.INTEGRITY_DATABASE_URL);
        try {
          await seed(db);
          const slot = new AppleStatusQueueDao(db, name);
          const subscription = () => db('billing_subscriptions').where('id', 51);
          const completed = (age: number) => db('billing_jobs').where(statusJob)
            .update({ status: 'completed', updated_at: before(age) });
          await subscription().update({ current_period_end: before(90) });
          expect(await slot.schedule(['sandbox'], 10)).equal(1);
          await completed(6);
          expect(await slot.schedule(['sandbox'], 10)).equal(0);
          await completed(91);
          expect(await slot.schedule(['sandbox'], 10)).equal(1);
          await completed(6);
          await subscription().update({ current_period_end: before(-3) });
          expect(await slot.schedule(['sandbox'], 10)).equal(1);
          await subscription().update({ current_period_end: before(600) });
          await completed(359);
          expect(await slot.schedule(['sandbox'], 10)).equal(0);
          await completed(361);
          expect(await slot.schedule(['sandbox'], 10)).equal(1);
        } finally { await cleanup(); }
      });

      it('coalesces scans, protects claimed jobs, and requires explicit Sandbox test enforcement', async () => {
        const { first: db, second, cleanup } = await disposableDatabase(driver, process.env.INTEGRITY_DATABASE_URL);
        try {
          await seed(db);
          const a = new AppleStatusQueueDao(db, name), b = new AppleStatusQueueDao(second, name);
          const settings = { enabled: true, staging: true, mode: 'dual', enforceTestPurchases: false, batchSize: 1 };
          const service = new AppleReconciliationService(a, {
            async reconcileSubscription() { throw new Error('Unexpected provider call'); }
          }, settings, createContainer().get(TYPES.LoggerService));
          const signal = new AbortController().signal;
          expect(await service.enqueueDue(signal)).equal(0);
          settings.staging = false;
          settings.enabled = false;
          expect(await service.enqueueDue(signal)).equal(0);
          await Promise.all([a.schedule(['sandbox'], 10), b.schedule(['sandbox'], 10)]);
          expect(await db('billing_jobs')).length(1);
          const jobs = new JobDao(db);
          const [claim] = await jobs.claimDue(name, 'worker-1', 2);
          if (!claim) throw new Error('Expected a due Apple subscription job.');
          expect(claim.payload).deep.equal({ subscriptionId: 51 });
          expect(await a.target(claim, ['production'])).equal(null);
          expect(await a.schedule(['sandbox'], 10)).equal(0);
          await db('billing_jobs').update({ locked_until: before(1) });
          expect(await a.schedule(['sandbox'], 10)).equal(0);
          const [winner] = await jobs.claimDue(name, 'worker-2', 2);
          if (!winner) throw new Error('Expected a due Apple subscription job.');
          expect(await jobs.complete(claim)).equal(false);
          expect(await jobs.complete(winner)).equal(true);
          settings.enabled = true;
          expect(await service.enqueueDue(signal)).equal(1);
          const [live] = await jobs.claimDue(name, 'worker-1', 2);
          if (!live) throw new Error('Expected a due Apple subscription job.');
          expect(live.payload).deep.equal({ subscriptionId: 52 });
          expect(await jobs.complete(live)).equal(true);
          await db('billing_jobs').update({ updated_at: before(30) });
          await db('billing_subscriptions').update({ current_period_end: before(-2) });
          expect(await service.enqueueDue(signal)).equal(0);
          await db('billing_jobs').update({ updated_at: before(365) });
          expect(await service.enqueueDue(signal)).equal(1);
        } finally {
          await cleanup();
        }
      });
    });
}
