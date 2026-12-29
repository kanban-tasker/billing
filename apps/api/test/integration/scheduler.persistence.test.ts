import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import sinon from 'sinon';
import { ScheduleDao } from '../../src/modules/scheduler/infrastructure/persistence/ScheduleDao.js';
import { JobDao } from '../../src/modules/jobs/infrastructure/persistence/JobDao.js';
import type { BillingSchedule } from '../../src/modules/scheduler/domain/ScheduleRepository.js';
import { up } from '../../src/db/migrations/20260919000100_durable_schedules.js';

const url = process.env.INTEGRITY_DATABASE_URL;

for (const client of ['sqlite', 'pg'] as const) {
  const suite = client === 'pg' && !url ? describe.skip : describe;
  suite(`ScheduleDao ${client}`, function () {
    this.timeout(15_000);
    let a: Knex;
    let b: Knex;
    let admin: Knex | undefined;
    let schema: string;
    let directory: string | undefined;
    let first: ScheduleDao;
    let second: ScheduleDao;
    const schedule: BillingSchedule = {
      name: 'reconciliation',
      jobType: 'reconciliation.run',
      payload: { provider: 'stripe' },
      enabled: true,
      intervalMs: 60_000
    };

    beforeEach(async () => {
      if (client === 'pg') {
        if (!url || !new URL(url).pathname.startsWith('/billing_integrity'))
          throw new Error('Disposable database required.');
        schema = 'schedules_' + randomUUID().replaceAll('-', '');
        admin = knex({ client: 'pg', connection: url });
        await admin.schema.createSchema(schema);
        a = knex({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 3 } });
        b = knex({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 3 } });
      } else {
        directory = await mkdtemp(join(tmpdir(), 'billing-schedules-'));
        const config = { client: 'better-sqlite3', connection: { filename: join(directory, 'test.db') }, useNullAsDefault: true };
        a = knex(config);
        b = knex(config);
        await a.raw('PRAGMA journal_mode = WAL');
      }
      await a.schema.createTable('billing_jobs', (table) => {
        table.increments('id');
        table.string('job_id').unique();
        table.string('queue_name');
        table.string('job_type');
        table.text('payload_json');
        table.string('status');
        table.integer('attempts');
        table.integer('max_attempts');
        table.timestamp('run_after');
        table.timestamp('locked_at');
        table.string('locked_by');
        table.timestamp('completed_at');
        table.text('last_error');
        table.timestamp('created_at');
        table.timestamp('updated_at');
      });
      await up(a);
      first = new ScheduleDao(a);
      second = new ScheduleDao(b);
      await first.configure('billing', [schedule], false);
      await a('billing_schedules').update({ next_due_at: new Date(Date.now() - 3600_000) });
    });

    afterEach(async () => {
      sinon.restore();
      await a?.destroy();
      if (b !== a) await b?.destroy();
      if (directory) await rm(directory, { recursive: true });
      if (admin) {
        await admin.schema.dropSchemaIfExists(schema, true);
        await admin.destroy();
        admin = undefined;
      }
    });

    if (client === 'sqlite') {
      it('bounds busy retries and rolls back before retrying', async () => {
        const busy = Object.assign(new Error('writer occupied'), { code: 'SQLITE_BUSY' });
        const insert = JobDao.prototype.enqueue;
        const stub = sinon.stub(JobDao.prototype, 'enqueue').callsFake(async function (this: JobDao, queue, input) {
          await insert.call(this, queue, input);
          throw busy;
        });
        const [result] = await Promise.allSettled([first.enqueueDue('billing', [schedule])]);
        expect(result).to.include({ status: 'rejected', reason: busy });
        expect(stub.callCount).to.equal(2);
        expect(await a('billing_jobs')).to.have.length(0);
        stub.restore();
        expect(await second.enqueueDue('billing', [schedule])).to.equal(1);
      });

      it('rechecks an occurrence when the other process committed after the due read', async () => {
        const insert = JobDao.prototype.enqueue;
        let raced = false;
        sinon.stub(JobDao.prototype, 'enqueue').callsFake(async function (this: JobDao, queue, input) {
          if (!raced) {
            raced = true;
            expect(await second.enqueueDue(queue, [schedule])).to.equal(1);
          }
          return insert.call(this, queue, input);
        });
        expect(await first.enqueueDue('billing', [schedule])).to.equal(0);
        expect(raced).to.equal(true);
        const jobs = await a('billing_jobs');
        expect(jobs).to.have.length(1);
        expect((await a('billing_schedules').first()).last_job_id).to.equal(jobs[0].job_id);
      });
    }

    it('creates exactly one overdue occurrence across competing schedulers', async () => {
      const counts = await Promise.all([
        first.enqueueDue('billing', [schedule]),
        second.enqueueDue('billing', [schedule])
      ]);
      expect(counts[0]! + counts[1]!).to.equal(1);
      expect(await a('billing_jobs')).to.have.length(1);
    });

    it('does not overlap an unfinished previous scan and coalesces missed runs', async () => {
      await first.enqueueDue('billing', [schedule]);
      // The second occurrence must have a different identity even within the same clock millisecond.
      await a('billing_schedules').update({ next_due_at: new Date(Date.now() - 1800_000) });
      expect(await second.enqueueDue('billing', [schedule])).to.equal(0);
      await a('billing_jobs').update({ status: 'completed' });
      expect(await second.enqueueDue('billing', [schedule])).to.equal(1);
      expect(await a('billing_jobs')).to.have.length(2);
      expect(await first.enqueueDue('billing', [schedule])).to.equal(0);
    });

    it('requires explicit configuration replacement and rejects stale pollers', async () => {
      const changed = { ...schedule, intervalMs: 120_000 };
      const [result] = await Promise.allSettled([second.configure('billing', [changed], false)]);
      expect(result?.status).to.equal('rejected');
      await second.configure('billing', [changed], true);
      const [stale] = await Promise.allSettled([first.enqueueDue('billing', [schedule])]);
      expect(stale?.status).to.equal('rejected');
    });

    it('does not enqueue disabled schedules', async () => {
      const disabled = { ...schedule, enabled: false };
      await first.configure('billing', [disabled], true);
      expect(await first.enqueueDue('billing', [disabled])).to.equal(0);
      expect(await a('billing_jobs')).to.have.length(0);
    });

    it('rolls back the job when interrupted before schedule advancement', async () => {
      const enqueue = JobDao.prototype.enqueue;
      const interrupted = sinon.stub(JobDao.prototype, 'enqueue').callsFake(async function (this: JobDao, queue, input) {
        await enqueue.call(this, queue, input);
        throw new Error('Injected interruption');
      });
      const [result] = await Promise.allSettled([first.enqueueDue('billing', [schedule])]);
      expect(result?.status).to.equal('rejected');
      expect(interrupted.callCount).to.equal(1);
      expect(await a('billing_jobs')).to.have.length(0);
      sinon.restore();
      expect(await second.enqueueDue('billing', [schedule])).to.equal(1);
    });
  });
}
