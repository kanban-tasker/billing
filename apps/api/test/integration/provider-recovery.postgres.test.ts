import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { JobDao } from '../../src/modules/jobs/infrastructure/persistence/JobDao.js';
import { JobExecutionContextImpl } from '../../src/modules/jobs/infrastructure/JobExecutionContextImpl.js';
import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import { ProviderEventDao } from '../../src/modules/webhooks/infrastructure/persistence/ProviderEventDao.js';
import { ProviderEventRepositoryImpl } from '../../src/modules/webhooks/infrastructure/persistence/ProviderEventRepositoryImpl.js';
import { ProviderEventProcessor } from '../../src/modules/webhooks/application/ProviderEventProcessor.js';
import { ProviderEventExecutionContextImpl } from '../../src/modules/webhooks/infrastructure/ProviderEventExecutionContextImpl.js';
import { UsageDao } from '../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { TimelineDao } from '../../src/modules/timeline/infrastructure/persistence/TimelineDao.js';

const url = process.env.INTEGRITY_DATABASE_URL;
(url ? describe : describe.skip)('ProviderRecovery PostgreSQL', function () {
  this.timeout(20_000);
  let admin: Knex; let a: Knex; let b: Knex; let schema: string;
  let first: ProviderEventDao; let second: ProviderEventDao;
  beforeEach(async () => {
    if (!url || !new URL(url).pathname.startsWith('/billing_integrity')) throw new Error('Use a disposable billing_integrity database.');
    schema = 'events_' + randomUUID().replaceAll('-', '');
    admin = knex({ client: 'pg', connection: url, pool: { min: 0, max: 2 } });
    await admin.schema.createSchema(schema);
    const options = { client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 4 },
      migrations: { directory: fileURLToPath(new URL('../../src/db/migrations', import.meta.url)), schemaName: schema, loadExtensions: ['.ts'] } };
    a = knex(options); b = knex(options); await a.migrate.latest();
    first = new ProviderEventDao(a); second = new ProviderEventDao(b);
  });
  afterEach(async () => {
    await Promise.all([a?.destroy(), b?.destroy()]);
    if (admin && schema) await admin.schema.dropSchemaIfExists(schema, true);
    await admin?.destroy();
  });
  const input = () => ({ provider: 'stripe', providerEventId: 'evt-test', eventType: 'test', payload: {} });
  const processor = (dao: ProviderEventDao) => new ProviderEventProcessor(new ProviderEventRepositoryImpl(dao),
    { durationMs: 120_000, renewalMs: 30_000 }, new ProviderEventExecutionContextImpl());

  it('persists one event and one recovery job under concurrent duplicate ingress', async () => {
    const ids = await Promise.all([first.create(input()), second.create(input())]);
    expect(ids[0]).to.equal(ids[1]);
    expect(await a('billing_provider_events')).to.have.length(1);
    expect(await a('billing_jobs')).to.have.length(1);
  });

  it('rolls back event acceptance when durable job insertion fails', async () => {
    await a.raw("CREATE FUNCTION fail_job() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test job failure'; END $$");
    await a.raw('CREATE TRIGGER fail_job BEFORE INSERT ON billing_jobs FOR EACH ROW EXECUTE FUNCTION fail_job()');
    expect((await Promise.allSettled([first.create(input())]))[0]?.status).to.equal('rejected');
    expect(await a('billing_provider_events')).to.have.length(0);
    await a.raw('DROP TRIGGER fail_job ON billing_jobs');
    expect(await second.create(input())).to.be.greaterThan(0);
  });

  it('accepts duplicate ingress during an active lease and recovers interrupted work exactly once', async () => {
    const id = await first.create(input());
    const interrupted = await first.claim(id, 'webhook', false);
    let processed = 0;
    await processor(second).process(id, 'stripe', 'webhook.retry', async () => { processed++; }, true);
    expect(processed).to.equal(0);
    expect(await a('billing_jobs')).to.have.length(1);
    expect(await first.listAttempts(id)).to.have.length(1);
    await a('billing_provider_events').where({ id }).update({ locked_until: new Date(Date.now() - 1000) });
    await second.recoverDue(['stripe'], 100);
    await processor(second).process(id, 'stripe', 'recovery', async () => { processed++; });
    expect(processed).to.equal(1);
    expect(await first.finish(interrupted!, 'processed')).to.equal(false);
    await processor(first).process(id, 'stripe', 'webhook.retry', async () => { processed++; }, true);
    expect(processed).to.equal(1);
  });

  it('recovers received work and rejects an overlapping replay while processing', async () => {
    const id = await first.create(input());
    const claim = await first.claim(id, 'webhook', false);
    expect(await second.claim(id, 'admin', true)).to.equal(undefined);
    await a('billing_provider_events').where({ id }).update({ locked_until: new Date(Date.now() - 1000) });
    await second.recoverDue(['stripe'], 100);
    let processed = 0;
    await processor(second).process(id, 'stripe', 'recovery', async () => { processed++; });
    expect(processed).to.equal(1);
    expect(await first.finish(claim!, 'failed', undefined, new Error('late'))).to.equal(false);
    expect((await first.findById(id))?.processing_status).to.equal('processed');
    await processor(first).process(id, 'stripe', 'webhook.retry', async () => { processed++; });
    expect(processed).to.equal(1);
  });

  it('rejects financial writes from an expired processing attempt', async () => {
    const [account] = await a('billing_accounts').insert({ product_code: 'test', external_account_id: 'a', external_account_type: 'user' }).returning('id');
    const id = await first.create(input()); const stale = await first.claim(id, 'webhook', false);
    await a('billing_provider_events').where({ id }).update({ locked_until: new Date(Date.now() - 1000) });
    const current = await second.claim(id, 'recovery', false);
    const context = new ProviderEventExecutionContextImpl();
    const grant = () => new UsageDao(a).grantCredits({ productCode: 'test', billingAccountId: Number(account.id), meterCode: 'credits', grantType: 'purchased_topup', amount: 100, sourceType: 'purchase', sourceId: 'once' });
    const [outcome] = await Promise.allSettled([context.run(stale!, grant)]);
    expect(outcome?.status).to.equal('rejected'); expect(await a('billing_credit_grants')).to.have.length(0);
    await context.run(current!, grant);
    expect(await a('billing_credit_grants')).to.have.length(1);
  });

  it('recovers after financial commit without duplicating credits or timeline entries', async () => {
    const [account] = await a('billing_accounts').insert({ product_code: 'test', external_account_id: 'a', external_account_type: 'user' }).returning('id');
    const id = await first.create(input()); const interrupted = await first.claim(id, 'webhook', false);
    const context = new ProviderEventExecutionContextImpl();
    const apply = async () => {
      await new UsageDao(a).grantCredits({ productCode: 'test', billingAccountId: Number(account.id), meterCode: 'credits', grantType: 'purchased_topup', amount: 100, sourceType: 'purchase', sourceId: 'once' });
      await new TimelineDao(a).append({ productCode: 'test', billingAccountId: Number(account.id), category: 'purchase', eventType: 'test', summary: 'fixture', deduplicationKey: 'provider-event:' + id });
    };
    await context.run(interrupted!, apply);
    await a('billing_provider_events').where({ id }).update({ locked_until: new Date(Date.now() - 1000) });
    await processor(second).process(id, 'stripe', 'recovery', apply);
    expect(await a('billing_credit_grants')).to.have.length(1);
    expect(await a('billing_account_timeline_events')).to.have.length(1);
    expect(Number((await a('billing_credit_grants').first()).remaining_amount)).to.equal(100);
    expect((await first.findById(id))?.processing_status).to.equal('processed');
  });

  it('rejects financial writes from a stale job even without a provider event', async () => {
    const [account] = await a('billing_accounts').insert({ product_code: 'test', external_account_id: 'job-account', external_account_type: 'user' }).returning('id');
    const jobs = new JobDao(a);
    await jobs.enqueue('test', { jobType: 'test' });
    const [old] = await jobs.claimDue('test', 'a', 1);
    await a('billing_jobs').update({ locked_until: new Date(Date.now() - 1000) });
    const [current] = await new JobDao(b).claimDue('test', 'b', 1);
    const context = new JobExecutionContextImpl();
    const grant = () => new UsageDao(a).grantCredits({ productCode: 'test', billingAccountId: Number(account.id), meterCode: 'credits', grantType: 'purchased_topup', amount: 100, sourceType: 'purchase', sourceId: 'job' });
    expect((await Promise.allSettled([context.run(old!, grant)]))[0]?.status).to.equal('rejected');
    expect(await a('billing_credit_grants')).to.have.length(0);
    await context.run(current!, grant);
    expect(await a('billing_credit_grants')).to.have.length(1);
  });

  it('recovers an actual process killed after its financial commit', async function () {
    // Keep cold Node/tsx and database startup separate from the financial commit deadline.
    this.timeout(45_000);
    const [account] = await a('billing_accounts').insert({ product_code: 'test', external_account_id: 'crash', external_account_type: 'user' }).returning('id');
    const id = await first.create(input());
    const child = fork(new URL('./fixtures/provider-worker.ts', import.meta.url), [], {
      execArgv: ['--import', 'tsx', '--conditions=development'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { ...process.env, INTEGRITY_SCHEMA: schema, INTEGRITY_EVENT_ID: String(id), INTEGRITY_ACCOUNT_ID: String(account.id),
        BILLING_WORK_LEASE_DURATION_MS: '1000', BILLING_WORK_LEASE_RENEWAL_MS: '100' }
    });
    // Subscribe before the handshake so an early worker exit cannot hang teardown.
    const stopped = new Promise<void>(resolve => child.once('close', () => resolve()));
    const waitFor = async (expected: 'ready' | 'committed', timeoutMs: number) => {
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        const [message] = await Promise.race([
          once(child, 'message', { signal }),
          stopped.then(() => { throw new Error(`Worker closed before ${expected}.`); })
        ]);
        expect(message).to.equal(expected);
      } catch (error) {
        if (signal.aborted) throw new Error(`Worker timed out waiting for ${expected}.`);
        throw error;
      }
    };
    let killed = false;
    try {
      await waitFor('ready', 25_000);
      const committed = waitFor('committed', 8_000);
      child.send('claim');
      await committed;
    } finally {
      if (child.exitCode === null && child.signalCode === null) killed = child.kill('SIGKILL');
      await stopped;
    }
    expect(killed).to.equal(true);
    expect((await second.findById(id))?.processing_status).to.equal('processing');
    expect(await b('billing_credit_grants')).to.have.length(1);
    expect(Number((await b('billing_credit_grants').first()).remaining_amount)).to.equal(100);
    await new Promise(resolve => setTimeout(resolve, 1200));
    await second.recoverDue(['stripe'], 100);
    await processor(second).process(id, 'stripe', 'recovery', () => new UsageDao(b).grantCredits({
      productCode: 'test', billingAccountId: Number(account.id), meterCode: 'credits', grantType: 'purchased_topup',
      amount: 100, sourceType: 'purchase', sourceId: 'killed-after-commit'
    }));
    expect((await second.findById(id))?.processing_status).to.equal('processed');
    expect(await a('billing_credit_grants')).to.have.length(1);
    expect(Number((await a('billing_credit_grants').first()).remaining_amount)).to.equal(100);
  });

  it('leaves historical unresolved rows outside automatic recovery', async () => {
    const [row] = await a('billing_provider_events').insert({ provider: 'stripe', provider_event_id: 'legacy', event_type: 'test', payload_json: '{}', processing_status: 'received' }).returning('id');
    const inventory = await first.recoveryInventory() as { excludedUnresolvedCount: number };
    expect(inventory.excludedUnresolvedCount).to.equal(1);
    expect(await first.recoverDue(['stripe'], 100)).to.equal(0);
    expect(await first.claim(Number(row.id), 'recovery', false)).to.equal(undefined);
    expect(await a('billing_jobs')).to.have.length(0);
    expect(await first.claim(Number(row.id), 'admin', true)).not.to.equal(undefined);
  });

  it('bounds repeated processing failures and permits explicit operator replay', async () => {
    const id = await first.create(input());
    for (let attempt = 0; attempt < 5; attempt++) {
      await a('billing_provider_events').where({ id }).update({ next_attempt_at: new Date(Date.now() - 1000) });
      await processor(first).process(id, 'stripe', 'recovery', async () => { throw new Error('fixture failure'); });
    }
    expect(Number((await first.findById(id))?.recovery_attempts)).to.equal(5);
    expect(await second.claim(id, 'recovery', false)).to.equal(undefined);
    await processor(second).process(id, 'stripe', 'admin', async () => undefined);
    expect((await first.findById(id))?.processing_status).to.equal('processed');
    expect(await first.listAttempts(id)).to.have.length(6);
  });
});
