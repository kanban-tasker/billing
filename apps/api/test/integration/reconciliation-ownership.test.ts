import assert from 'node:assert/strict';
import { parseJson } from '../../src/db/knex.js';
import { BillingActivityBackfillRepositoryImpl } from '../../src/modules/billing-activity/infrastructure/persistence/BillingActivityBackfillRepositoryImpl.js';
import { ReconciliationRepositoryImpl } from '../../src/modules/reconciliation/infrastructure/persistence/ReconciliationRepositoryImpl.js';
import { LeaseLostError } from '../../src/modules/jobs/domain/WorkLease.js';
import { JobExecutionContextImpl } from '../../src/modules/jobs/infrastructure/JobExecutionContextImpl.js';
import { JobDao } from '../../src/modules/jobs/infrastructure/persistence/JobDao.js';
import { ReconciliationDao } from '../../src/modules/reconciliation/infrastructure/persistence/ReconciliationDao.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

const input = { provider: 'stripe', repair: false };
const summary = { checkedCount: 1, driftCount: 0, repairedCount: 0 };
const item = { provider: 'stripe', resourceType: 'subscription', providerResourceId: 'fixture', driftType: 'missing_local_record' };
const execution = new JobExecutionContextImpl();

for (const client of ['sqlite', 'pg'] as const) {
  const suite = client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe;
  suite(`Reconciliation attempt ownership on ${client}`, function () {
    this.timeout(30_000);
    let databases: Awaited<ReturnType<typeof disposableDatabase>>;
    beforeEach(async () => { databases = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL); });
    afterEach(async () => { await databases?.cleanup(); });

    it('only interrupts the expired attempt and fences all stale history writes', async () => {
      const { first, second } = databases;
      const jobs = new JobDao(first), replacement = new JobDao(second);
      const runs = new ReconciliationDao(first), resumed = new ReconciliationDao(second);
      await jobs.enqueue('billing', { jobType: 'reconciliation.run' });
      await jobs.enqueue('billing', { jobType: 'reconciliation.run' });
      const [old, other] = await jobs.claimDue('billing', 'worker', 2);
      assert.ok(old && other);
      const abandoned = Number((await execution.run(old, () => runs.createRun(input))).id);
      const live = Number((await execution.run(other, () => runs.createRun(input))).id);
      const manual = Number((await resumed.createRun(input)).id);
      await first('billing_reconciliation_runs').insert({ provider: 'stripe', status: 'running', repair: false });
      const legacy = await first('billing_reconciliation_runs').orderBy('id', 'desc').first();
      const marker = parseJson((await runs.findRun(abandoned))?.metadata_json, {});
      assert.deepEqual(marker, { _scheduledAttempt: { jobRecordId: old.id, attempt: 1 } });
      const visible = await new ReconciliationRepositoryImpl(runs).listRuns();
      assert.deepEqual(visible.find(row => row.id === abandoned)?.metadata, {});
      const backfill = await new BillingActivityBackfillRepositoryImpl(first).collect();
      assert.deepEqual(backfill.reconciliation_runs?.find(row => row.relatedResourceId === abandoned)?.metadata, {});
      await first('billing_reconciliation_runs').update({ started_at: new Date(0) });
      assert.equal(await jobs.renew(old), true);
      assert.deepEqual(await replacement.claimDue('billing', 'contender', 2), []);
      assert.equal((await runs.findRun(abandoned))?.status, 'running');
      await first('billing_jobs').where({ id: old.id }).update({ locked_until: new Date(0) });
      await assert.rejects(execution.run(old, () => runs.completeRun(abandoned, summary)), LeaseLostError);
      const [next] = await replacement.claimDue('billing', 'worker', 1);
      assert.ok(next);
      assert.equal(next.id, old.id);
      assert.equal(next.attempts, old.attempts + 1);
      assert.notEqual(next.claim.token, old.claim.token);
      const recovered = Number((await execution.run(next, () => resumed.createRun(input))).id);
      const history = await resumed.findRun(abandoned);
      assert.equal(history?.status, 'failed');
      assert.match(String(history.error_message), /interrupted/);
      assert.ok(history.completed_at);
      assert.deepEqual(parseJson(history.metadata_json, null), {});
      assert.deepEqual(parseJson((await resumed.findRun(recovered))?.metadata_json, null),
        { _scheduledAttempt: { jobRecordId: next.id, attempt: 2 } });
      await assert.rejects(execution.run(old, () => runs.createRun(input)), LeaseLostError);
      await assert.rejects(execution.run(old, () => runs.addItem({ ...item, runId: abandoned })), LeaseLostError);
      await assert.rejects(execution.run(old, () => runs.completeRun(abandoned, summary)), LeaseLostError);
      await assert.rejects(execution.run(old, () => runs.failRun(abandoned, 'late')), LeaseLostError);
      await assert.rejects(execution.run(next, () => resumed.completeRun(live, summary)), LeaseLostError);
      await assert.rejects(runs.completeRun(recovered, summary), LeaseLostError);
      assert.deepEqual(await resumed.findRun(abandoned), history);
      assert.deepEqual(await resumed.listItems(abandoned), []);
      assert.equal((await resumed.findRun(live))?.status, 'running');
      assert.equal((await resumed.findRun(manual))?.status, 'running');
      assert.equal((await resumed.findRun(legacy.id))?.status, 'running');
      assert.deepEqual(parseJson((await resumed.findRun(manual))?.metadata_json, null), {});
      assert.equal((await resumed.completeRun(manual, summary)).status, 'completed');
      assert.equal((await execution.run(other, () => runs.completeRun(live, summary))).status, 'completed');
      assert.equal((await execution.run(next, () => resumed.completeRun(recovered, summary))).status, 'completed');
      assert.equal(await replacement.complete(next), true);
      assert.equal(await jobs.complete(other), true);
      assert.deepEqual(await jobs.claimDue('billing', 'worker', 1), []);
    });

    it('closes a last abandoned attempt but preserves an already completed run after a crash', async () => {
      const { first } = databases;
      const jobs = new JobDao(first), runs = new ReconciliationDao(first);
      for (const completed of [false, true]) {
        await jobs.enqueue('billing', { jobType: 'reconciliation.run', maxAttempts: 1 });
        const [job] = await jobs.claimDue('billing', 'worker', 1);
        assert.ok(job);
        const runId = Number((await execution.run(job, () => runs.createRun(input))).id);
        if (completed) await execution.run(job, () => runs.completeRun(runId, summary));
        await first('billing_jobs').where({ id: job.id }).update({ locked_until: new Date(0) });
        assert.deepEqual(await jobs.claimDue('billing', 'replacement', 1), []);
        assert.equal((await first('billing_jobs').where({ id: job.id }).first()).status, 'failed');
        const history = await runs.findRun(runId);
        assert.equal(history?.status, completed ? 'completed' : 'failed');
        assert.ok(history.completed_at);
        if (completed) assert.equal(history.error_message, null);
      }
    });

    it('closes an unfinished run on release and fences a stale deferred owner even when attempt numbers repeat', async () => {
      const { first } = databases;
      const jobs = new JobDao(first), runs = new ReconciliationDao(first);
      await jobs.enqueue('billing', { jobType: 'reconciliation.run' });
      const [initial] = await jobs.claimDue('billing', 'worker', 1);
      assert.ok(initial);
      const start = () => runs.createRun(input);
      const one = await execution.run(initial, start);
      assert.ok(await jobs.defer(initial, new Date(0)));
      assert.equal((await runs.findRun(Number(one.id)))?.status, 'failed');
      const [retry] = await jobs.claimDue('billing', 'worker', 1);
      assert.ok(retry);
      assert.equal(initial.attempts, retry.attempts);
      const two = await execution.run(retry, start);
      assert.equal(await jobs.fail(initial, 'late'), false);
      await assert.rejects(execution.run(initial, () => runs.completeRun(Number(two.id), summary)), LeaseLostError);
      assert.equal((await runs.findRun(Number(two.id)))?.status, 'running');
      assert.ok(await jobs.fail(retry, 'retry', new Date(0)));
      assert.equal((await runs.findRun(Number(two.id)))?.status, 'failed');
      const [last] = await jobs.claimDue('billing', 'worker', 1);
      assert.ok(last);
      const three = await execution.run(last, start);
      const metadata = { notIngestedProviderEvents: { count: 1, byEventType: { renewal: 1 } } };
      await execution.run(last, () => runs.completeRun(Number(three.id), { ...summary, metadata }));
      assert.ok(await jobs.complete(last));
      const run = await runs.findRun(Number(three.id));
      assert.equal(run?.status, 'completed');
      assert.deepEqual(parseJson(run.metadata_json, null), metadata);
    });
  });
}
