import { expect } from 'chai';
import knex from 'knex';
import type { Knex } from 'knex';
import { JobDao } from '../../../../../../src/modules/jobs/infrastructure/persistence/JobDao.js';

describe('JobDao', () => {
  let db: Knex;

  beforeEach(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('billing_jobs', (table) => {
      table.increments('id').primary();
      table.string('job_id').notNullable().unique();
      table.string('queue_name').notNullable();
      table.string('job_type').notNullable();
      table.text('payload_json').notNullable();
      table.string('status').notNullable();
      table.integer('attempts').notNullable().defaultTo(0);
      table.integer('max_attempts').notNullable().defaultTo(5);
      table.timestamp('run_after').notNullable();
      table.timestamp('locked_at');
      table.string('locked_by');
      table.string('claim_token'); table.timestamp('locked_until');
      table.timestamp('completed_at');
      table.text('last_error');
      table.timestamp('created_at').notNullable();
      table.timestamp('updated_at').notNullable();
    });
  });

  afterEach(async () => {
    await db.destroy();
  });

  describe('complete/list', () => {
    it('maps numeric SQLite timestamps to valid Date values', async () => {
      const dao = new JobDao(db);
      await dao.enqueue('billing', { jobId: 'job-numeric-date', jobType: 'checkout-maintenance.mark-expired', payload: {} });
      const [claim] = await dao.claimDue('billing', 'worker-1', 1);
      expect(await dao.complete(claim!)).to.equal(true);

      const [completed] = await dao.list({ jobType: 'checkout-maintenance.mark-expired' });

      expect(completed?.status).to.equal('completed');
      expect(completed?.completedAt).to.be.instanceOf(Date);
      expect(Number.isNaN(completed?.completedAt?.getTime())).to.equal(false);
    });

    it('clears stale failure metadata when a retried job completes', async () => {
      const dao = new JobDao(db);
      const job = await dao.enqueue('billing', { jobId: 'job-retried', jobType: 'google-play.rtdn.process', payload: {} });
      const [claim] = await dao.claimDue('billing', 'worker-1', 1);
      await db('billing_jobs').where({ job_id: job.jobId }).update({
        status: 'processing',
        last_error: 'temporary failure',
        locked_at: new Date(),
        locked_by: 'worker-1'
      });

      await dao.complete(claim!);

      const [completed] = await dao.list({ jobType: 'google-play.rtdn.process' });
      expect(completed?.status).to.equal('completed');
      expect(completed?.lastError).to.equal(null);
    });

    it('defers lock contention without retaining an operational error', async () => {
      const dao = new JobDao(db);
      const job = await dao.enqueue('billing', { jobId: 'job-contended', jobType: 'google-play.rtdn.process', payload: {} });
      const retryAt = new Date(Date.now() + 10_000);
      const [claim] = await dao.claimDue('billing', 'worker-1', 1);
      await db('billing_jobs').where({ job_id: job.jobId }).update({
        status: 'processing',
        last_error: 'stale error',
        locked_at: new Date(),
        locked_by: 'worker-1'
      });

      await dao.defer(claim!, retryAt);

      const [deferred] = await dao.list({ jobType: 'google-play.rtdn.process' });
      expect(deferred?.status).to.equal('queued');
      expect(deferred?.runAfter.getTime()).to.equal(retryAt.getTime());
      expect(deferred?.lockedAt).to.equal(null);
      expect(deferred?.lastError).to.equal(null);
    });

    it('reclaims stale processing jobs after a worker crash', async () => {
      const dao = new JobDao(db);
      const staleLockedAt = new Date(Date.now() - 31 * 60_000);
      await db('billing_jobs').insert({
        job_id: 'job-stale-processing',
        queue_name: 'billing',
        job_type: 'product-events.deliver',
        payload_json: '{}',
        status: 'processing',
        attempts: 1,
        max_attempts: 5,
        run_after: new Date(Date.now() - 60_000),
        locked_at: staleLockedAt,
        locked_by: 'dead-worker',
        created_at: staleLockedAt,
        updated_at: staleLockedAt
      });

      const claimed = await dao.claimDue('billing', 'worker-2', 1);

      expect(claimed).to.have.length(1);
      expect(claimed[0]?.jobId).to.equal('job-stale-processing');
      expect(claimed[0]?.attempts).to.equal(2);
      expect(claimed[0]?.lockedBy).to.equal('worker-2');
    });

    it('rejects every stale-owner update after takeover', async () => {
      const dao = new JobDao(db);
      await dao.enqueue('billing', { jobType: 'test' });
      const [old] = await dao.claimDue('billing', 'a', 1);
      await db('billing_jobs').update({ locked_until: new Date(Date.now() - 1000) });
      expect(await dao.renew(old!)).to.equal(false);
      const [current] = await dao.claimDue('billing', 'b', 1);
      expect(current!.claim.token).not.to.equal(old!.claim.token);
      expect(await dao.complete(old!)).to.equal(false);
      expect(await dao.fail(old!, new Error('late'))).to.equal(false);
      expect(await dao.defer(old!, new Date())).to.equal(false);
      expect(await dao.renew(current!)).to.equal(true);
      expect(await dao.complete(current!)).to.equal(true);
      expect(await dao.fail(old!, new Error('late again'))).to.equal(false);
      expect((await dao.list())[0]!.status).to.equal('completed');
    });

    it('exhausts repeatedly abandoned work', async () => {
      const dao = new JobDao(db);
      await dao.enqueue('billing', { jobType: 'test', maxAttempts: 1 });
      await dao.claimDue('billing', 'a', 1);
      await db('billing_jobs').update({ locked_until: new Date(Date.now() - 1000) });
      expect(await dao.claimDue('billing', 'b', 1)).to.have.length(0);
      expect((await dao.list())[0]!.status).to.equal('failed');
      expect((await dao.list())[0]!.lockedAt).to.equal(null);
    });

    it('does not steal recently locked processing jobs', async () => {
      const dao = new JobDao(db);
      const lockedAt = new Date();
      await db('billing_jobs').insert({
        job_id: 'job-active-processing',
        queue_name: 'billing',
        job_type: 'product-events.deliver',
        payload_json: '{}',
        status: 'processing',
        attempts: 1,
        max_attempts: 5,
        run_after: new Date(Date.now() - 60_000),
        locked_at: lockedAt,
        locked_by: 'active-worker',
        created_at: lockedAt,
        updated_at: lockedAt
      });

      const claimed = await dao.claimDue('billing', 'worker-2', 1);

      expect(claimed).to.have.length(0);
    });
  });
});
