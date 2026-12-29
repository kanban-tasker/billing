import knex, { type Knex } from 'knex';
import { expect } from 'chai';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { DatabaseStageTiming } from '../../src/telemetry/DatabaseStageTiming.js';
import { StageTimingDiagnostics, type FinishTiming, type TimingOperation } from '../../src/telemetry/StageTimingDiagnostics.js';

const url = process.env.INTEGRITY_DATABASE_URL;

(url ? describe : describe.skip)('PostgreSQL stage timing', function () {
  this.timeout(15000);
  let fixture: Awaited<ReturnType<typeof disposableDatabase>>;
  let database: Knex;
  let diagnostics: StageTimingDiagnostics;
  let observer: DatabaseStageTiming;
  let events: Record<string, unknown>[];

  beforeEach(async () => {
    fixture = await disposableDatabase('pg', url);
    await fixture.first.schema.createTable('timing_fixture', table => {
      table.integer('id').primary();
      table.text('private_value');
    });
    await fixture.first('timing_fixture').insert({ id: 1, private_value: 'private-fixture-value' });

    database = knex({
      client: 'pg',
      connection: url!,
      searchPath: fixture.first.client.config.searchPath,
      pool: { min: 0, max: 1 },
      acquireConnectionTimeout: 100
    });
    events = [];
    diagnostics = new StageTimingDiagnostics(true);
    diagnostics.bindLogger({ debug() {}, warn() {}, error() {}, info(_message, meta) { events.push(meta!); } });
    observer = new DatabaseStageTiming(database, 'financial', diagnostics);
  });

  afterEach(async () => {
    observer?.dispose();
    await database?.destroy();
    await fixture?.cleanup();
  });

  function observe<T>(operation: TimingOperation, work: () => PromiseLike<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      diagnostics.runRequest(operation, '1'.repeat(32), finish => {
        Promise.resolve(work()).then(value => {
          finish('success', 200);
          resolve(value);
        }, error => {
          finish('failed', 503);
          reject(error);
        });
      });
    });
  }

  it('separates real pool acquisition failure from executed queries without changing results', async () => {
    const held = await database.client.acquireConnection();
    try {
      const [failure] = await Promise.allSettled([observe('status', () => database('timing_fixture').first())]);
      expect(failure?.status).to.equal('rejected');
      expect(events.some(event => event.stage === 'pool-acquire' && event.outcome === 'failed')).to.equal(true);
      expect(events.some(event => event.stage === 'query-execution')).to.equal(false);
    } finally {
      await database.client.releaseConnection(held);
    }

    const row = await observe('plans', () => database('timing_fixture').first());
    expect(row).to.include({ id: 1, private_value: 'private-fixture-value' });
    expect(events.some(event => event.stage === 'query-execution' && event.outcome === 'success')).to.equal(true);
    expect(JSON.stringify(events)).not.to.match(/private-fixture|select |timing_fixture|__knex/);

    diagnostics.bindLogger({ debug() {}, warn() {}, error() {}, info() { throw new Error('private exporter'); } });
    expect((await observe('plans', () => database('timing_fixture').first())).id).to.equal(1);
  });

  it('records held-lock execution timeout and bounded late completion after caller close without cancelling SQL', async () => {
    await database.raw("set lock_timeout = '150ms'");
    const blocker = await fixture.first.transaction();
    await blocker('timing_fixture').where({ id: 1 }).forUpdate().first();

    try {
      const [failure] = await Promise.allSettled([observe('status', () => database('timing_fixture').where({ id: 1 }).forUpdate().first())]);
      expect(failure?.status).to.equal('rejected');
      if (failure?.status === 'rejected') expect(failure.reason.code).to.equal('55P03');
      expect(events.find(event => event.stage === 'query-execution' && event.outcome === 'failed'))
        .to.include({ failureFamily: 'lock-timeout' });
      expect(events.some(event => event.stage === 'query-execution' && event.outcome === 'failed' && Number(event.durationMs) >= 100)).to.equal(true);
    } finally {
      await blocker.rollback();
    }

    await database.raw("set lock_timeout = '2s'");
    const secondBlocker = await fixture.first.transaction();
    await secondBlocker('timing_fixture').where({ id: 1 }).forUpdate().first();
    let close!: FinishTiming;
    let pending!: Promise<unknown>;
    const dispatched = new Promise<void>(resolve => database.once('query', () => resolve()));
    diagnostics.runRequest('usage-summary', '2'.repeat(32), finish => {
      close = finish;
      pending = Promise.resolve(database('timing_fixture').where({ id: 1 }).forUpdate().first());
    });

    try {
      await dispatched;
      close('aborted');
      expect(events.find(event => event.requestId === '2'.repeat(32) && event.stage === 'request'))
        .to.include({ outcome: 'aborted', diagnosticCoverage: 'pending', pendingStages: 1 });

      await new Promise(resolve => setTimeout(resolve, 50));
      await secondBlocker.commit();
      await pending;

      expect(events.find(event => event.requestId === '2'.repeat(32) && event.stage === 'query-execution'))
        .to.include({ afterRequestEnd: true, outcome: 'success' });
      expect((await database('timing_fixture').first()).private_value).to.equal('private-fixture-value');
      expect(JSON.stringify(events)).not.to.contain('lockWait');
    } finally {
      if (!secondBlocker.isCompleted()) await secondBlocker.rollback();
      await Promise.allSettled([pending]);
    }
  });

  it('leaves real transaction boundaries explicitly unmeasured instead of treating them as zero-duration SQL', async () => {
    const row = await observe('usage-summary', () => database.transaction(transaction => transaction('timing_fixture').first()));
    expect(row.id).to.equal(1);
    const unmeasured = events.filter(event => event.stage === 'query-execution' && event.outcome === 'unobserved');
    expect(unmeasured).to.have.length(2);
    expect(unmeasured.every(event => event.timingMeasured === false)).to.equal(true);
    expect(events.find(event => event.stage === 'request')).to.include({ diagnosticCoverage: 'dropped', droppedStages: 2, pendingStages: 0 });
    expect(JSON.stringify(events)).not.to.match(/private-fixture|select |timing_fixture|__knex/);
  });
});
