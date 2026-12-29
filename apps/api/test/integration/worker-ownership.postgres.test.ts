import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import { JobDao } from '../../src/modules/jobs/infrastructure/persistence/JobDao.js';
import type { ClaimedBillingJob } from '../../src/modules/jobs/domain/JobQueue.js';
import { ProductEventDao } from '../../src/modules/product-events/infrastructure/persistence/ProductEventDao.js';
import { up as productEvents } from '../../src/db/migrations/20260702000100_product_events.js';
import { up as ownership } from '../../src/db/migrations/20260918000100_worker_ownership.js';

const url = process.env.INTEGRITY_DATABASE_URL;
(url ? describe : describe.skip)('WorkerOwnership PostgreSQL', function () {
  this.timeout(15_000);
  let admin: Knex; let a: Knex; let b: Knex; let schema: string;
  let child: ChildProcess | undefined;
  beforeEach(async () => {
    if (!url || !new URL(url).pathname.startsWith('/billing_integrity')) throw new Error('Use a disposable billing_integrity database.');
    schema = 'ownership_' + randomUUID().replaceAll('-', '');
    admin = knex({ client: 'pg', connection: url });
    await admin.schema.createSchema(schema);
    a = knex({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 3 } });
    b = knex({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 3 } });
    await a.schema.createTable('billing_accounts', table => { table.increments('id'); table.string('product_code', 120).notNullable(); table.string('external_account_id'); });
    await a.schema.createTable('billing_jobs', table => {
      table.increments('id'); table.string('job_id').unique(); table.string('queue_name'); table.string('job_type');
      table.text('payload_json'); table.string('status'); table.integer('attempts'); table.integer('max_attempts');
      table.timestamp('run_after'); table.timestamp('locked_at'); table.string('locked_by'); table.timestamp('completed_at');
      table.text('last_error'); table.timestamp('created_at'); table.timestamp('updated_at');
    });
    await productEvents(a); await ownership(a);
  });
  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(resolve => child!.once('exit', () => resolve()));
      child.kill('SIGKILL'); await exited;
    }
    child = undefined;
    await Promise.all([a?.destroy(), b?.destroy()]);
    if (admin && schema) await admin.schema.dropSchemaIfExists(schema, true);
    await admin?.destroy();
  });

  it('gives a job to one claimant and rejects all late writes after takeover', async () => {
    const first = new JobDao(a); const second = new JobDao(b);
    await first.enqueue('billing', { jobType: 'test' });
    const [left, right] = await Promise.all([first.claimDue('billing', 'a', 1), second.claimDue('billing', 'b', 1)]);
    expect(left.length + right.length).to.equal(1);
    const old = [...left, ...right][0]!;
    await a('billing_jobs').update({ locked_until: new Date(Date.now() - 1000) });
    const [current] = await second.claimDue('billing', 'new-owner', 1);
    expect(await first.renew(old)).to.equal(false);
    expect(await first.complete(old)).to.equal(false);
    expect(await first.defer(old, new Date())).to.equal(false);
    expect(await second.complete(current!)).to.equal(true);
    expect(await first.fail(old, new Error('late failure'))).to.equal(false);
    expect((await second.list())[0]!.status).to.equal('completed');
  });

  it('prevents a late delivery failure from overwriting successful delivery', async () => {
    const [account] = await a('billing_accounts').insert({ product_code: 'test', external_account_id: 'fixture' }).returning('id');
    const first = new ProductEventDao(a); const second = new ProductEventDao(b);
    await first.insertEventWithDeliveries({ productCode: 'test', billingAccountId: Number(account.id), eventType: 'ai_credits.granted',
      idempotencyKey: 'test', source: { provider: 'stripe', resourceType: 'test', resourceId: 'test' }, payload: {} },
      [{ key: 'test', productCode: 'test', enabled: true, authMode: 'hmac', url: 'http://127.0.0.1:1', eventTypes: [] }], 3);
    const [old] = await first.claimDueDeliveries('a', 1);
    await a('billing_product_event_deliveries').update({ locked_until: new Date(Date.now() - 1000) });
    const [current] = await second.claimDueDeliveries('b', 1);
    expect(await second.markDelivered(current!)).to.equal(true);
    expect(await first.markFailed(old!, new Error('late'), new Date())).to.equal(false);
    expect(await first.renew(old!)).to.equal(false);
    expect((await a('billing_product_event_deliveries').first()).status).to.equal('delivered');
  });

  it('clears abandoned delivery ownership and advances its terminal timestamp', async () => {
    const [account] = await a('billing_accounts').insert({ product_code: 'test', external_account_id: 'fixture' }).returning('id');
    const dao = new ProductEventDao(a);
    await dao.insertEventWithDeliveries({ productCode: 'test', billingAccountId: Number(account.id), eventType: 'ai_credits.granted',
      idempotencyKey: 'exhausted', source: { provider: 'stripe', resourceType: 'test', resourceId: 'test' }, payload: {} },
      [{ key: 'test', productCode: 'test', enabled: true, authMode: 'hmac', url: 'http://127.0.0.1:1', eventTypes: [] }], 1);
    await dao.claimDueDeliveries('old', 1);
    const oldTime = new Date(Date.now() - 60_000);
    await a('billing_product_event_deliveries').update({ locked_until: oldTime, updated_at: oldTime });
    expect(await dao.claimDueDeliveries('new', 1)).to.have.length(0);
    const row = await a('billing_product_event_deliveries').first();
    expect(row.status).to.equal('failed');
    for (const column of ['locked_at', 'locked_by', 'locked_until', 'claim_token']) expect(row[column]).to.equal(null);
    expect(new Date(row.updated_at).getTime()).to.be.greaterThan(oldTime.getTime());
  });

  for (const action of ['pause', 'kill', 'pause-default'] as const) {
    it('recovers after an actual child process ' + action, async function () {
      if (process.platform === 'win32' || (action === 'pause-default' && process.env.BILLING_RUN_DEFAULT_LEASE_ACCEPTANCE !== 'true')) this.skip();
      const durationMs = action === 'pause-default' ? 120_000 : 1000;
      this.timeout(durationMs + 15_000);
      await new JobDao(a).enqueue('billing', { jobType: 'test' });
      child = fork(new URL('./fixtures/lease-worker.ts', import.meta.url), [], {
        execArgv: ['--import', 'tsx', '--conditions=development'],
        env: { ...process.env, INTEGRITY_SCHEMA: schema, BILLING_WORK_LEASE_DURATION_MS: String(durationMs), BILLING_WORK_LEASE_RENEWAL_MS: action === 'pause-default' ? '30000' : '100' },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc']
      });
      const old = await message<ClaimedBillingJob>(child);
      expect(old.claim.owner).to.equal('child');
      if (action !== 'kill') child.kill('SIGSTOP');
      else {
        const exited = new Promise<void>(resolve => child!.once('exit', () => resolve()));
        child.kill('SIGKILL'); await exited;
      }
      await new Promise(resolve => setTimeout(resolve, durationMs + 200));
      const [current] = await new JobDao(b).claimDue('billing', 'survivor', 1);
      expect(current).not.to.equal(undefined);
      expect(await new JobDao(b).complete(current!)).to.equal(true);
      if (action !== 'kill') {
        const result = message<boolean>(child);
        child.kill('SIGCONT'); child.send('complete');
        expect(await result).to.equal(false);
      }
      expect((await a('billing_jobs').first()).status).to.equal('completed');
    });
  }
});

function message<T>(child: ChildProcess): Promise<T> {
  return new Promise((resolve, reject) => {
    const onMessage = (value: unknown) => { cleanup(); resolve(value as T); };
    const onExit = () => { cleanup(); reject(new Error('Worker exited before its response.')); };
    const timer = setTimeout(() => { cleanup(); reject(new Error('Worker response timed out.')); }, 8000);
    const cleanup = () => { clearTimeout(timer); child.off('message', onMessage); child.off('exit', onExit); };
    child.once('message', onMessage); child.once('exit', onExit);
  });
}
