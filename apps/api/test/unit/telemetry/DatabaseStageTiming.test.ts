import { EventEmitter } from 'node:events';
import type { Knex } from 'knex';
import { expect } from 'chai';
import { DatabaseStageTiming } from '../../../src/telemetry/DatabaseStageTiming.js';
import { StageTimingDiagnostics } from '../../../src/telemetry/StageTimingDiagnostics.js';

function fixture(enabled = true, capacity = 256) {
  const database = Object.assign(new EventEmitter(), { client: { pool: new EventEmitter() } });
  const events: Record<string, unknown>[] = [];
  const diagnostics = new StageTimingDiagnostics(enabled, 64, () => 0);
  diagnostics.bindLogger({ debug() {}, warn() {}, error() {}, info(_message, meta) { events.push(meta!); } });
  const observer = new DatabaseStageTiming(database as unknown as Knex, 'financial', diagnostics, capacity);
  return { database, events, diagnostics, observer, pool: database.client.pool };
}

describe('DatabaseStageTiming', () => {
  it('installs no database or pool listener when disabled', () => {
    const { database, pool } = fixture(false);
    expect(database.eventNames()).to.have.length(0);
    expect(pool.eventNames()).to.have.length(0);
  });

  it('separates failed acquisitions from executed queries and never reads SQL, parameters or errors', () => {
    const { database, diagnostics, events, pool, observer } = fixture();
    const query = { __knexQueryUid: 'private-query-key', get sql() { throw new Error('private SQL'); },
      get bindings() { throw new Error('private parameters'); } };
    diagnostics.runRequest('status', '1'.repeat(32), finish => {
      pool.emit('acquireRequest', 1);
      pool.emit('acquireFail', 1, new Error('private pool credential'));
      pool.emit('acquireRequest', 2);
      pool.emit('acquireSuccess', 2, { privateConnection: true });
      database.emit('query', query);
      database.emit('query-error', new Error('private server query'), query);
      finish('failed', 503);
    });
    expect(events.map(event => [event.stage, event.outcome])).to.deep.equal([
      ['pool-acquire', 'failed'], ['pool-acquire', 'success'], ['query-execution', 'failed'], ['request', 'failed']
    ]);
    expect(JSON.stringify(events)).not.to.contain('private');
    observer.dispose();
    expect(database.eventNames()).to.have.length(0);
    expect(pool.eventNames()).to.have.length(0);
  });

  it('reports bounded map overflow, unsupported identities and shutdown coverage', () => {
    const { database, diagnostics, events, pool } = fixture(true, 1);
    diagnostics.runRequest('status', '1'.repeat(32), finish => {
      pool.emit('acquireRequest', 1);
      pool.emit('acquireRequest', 2);
      database.emit('query', { get __knexQueryUid() { throw new Error('private accessor'); } });
      database.emit('query', { __knexQueryUid: 'held' });
      pool.emit('poolDestroyRequest', 3);
      finish('success');
    });
    expect(events.at(-1)).to.include({ diagnosticCoverage: 'dropped', pendingStages: 0 });
    expect(events.filter(event => event.outcome === 'unobserved')).to.have.length(4);
    expect(JSON.stringify(events)).not.to.contain('private');
    expect(database.eventNames()).to.have.length(0);
    expect(pool.eventNames()).to.have.length(0);
  });

  it('exports only fixed failure families and isolates hostile native-code access', () => {
    const { database, diagnostics, events, pool } = fixture();
    const errors = [
      { code: '55P03', message: 'private SQL' }, { code: '57014' }, { code: '08006' },
      { code: 'ECONNRESET' }, { code: 'private-code' }, { get code() { throw new Error('private getter'); } }
    ];
    diagnostics.runRequest('status', '1'.repeat(32), finish => {
      errors.forEach((error, index) => {
        const query = { __knexQueryUid: String(index) };
        database.emit('query', query);
        database.emit('query-error', error, query);
      });
      pool.emit('acquireRequest', 1);
      pool.emit('acquireFail', 1, { code: 'ETIMEDOUT' });
      finish('failed', 503);
    });
    expect(events.filter(event => event.stage === 'query-execution').map(event => event.failureFamily))
      .to.deep.equal(['lock-timeout', 'query-cancelled', 'connection', 'connection', 'unknown', 'unknown']);
    expect(events.at(-2)).to.include({ failureFamily: 'connection', pool: 'financial' });
    expect(events.at(-1)).to.include({ diagnosticCoverage: 'unknown' });
    expect(JSON.stringify(events)).not.to.match(/private|55P03|57014|08006|ECONNRESET|ETIMEDOUT/);
  });

  it('keeps the hard pending-map bound even when supplied capacity is not finite', () => {
    const { database, diagnostics, events, observer } = fixture(true, NaN);
    diagnostics.runRequest('status', '1'.repeat(32), finish => {
      for (let index = 0; index < 300; index++) database.emit('query', { __knexQueryUid: String(index) });
      finish('aborted');
    });
    expect(events.at(-1)).to.include({ pendingStages: 256, diagnosticCoverage: 'dropped' });
    observer.dispose();
  });

  for (const scenario of ['missing-identity', 'duplicate-identity', 'capacity', 'disposal'] as const) {
    it(`marks ${scenario} bookkeeping as unmeasured rather than a zero-duration SQL observation`, () => {
      const { database, diagnostics, events, observer } = fixture(true, 1);
      diagnostics.runRequest('status', '1'.repeat(32), finish => {
        database.emit('query', scenario === 'missing-identity' ? {} : { __knexQueryUid: 'first' });
        if (scenario === 'duplicate-identity') database.emit('query', { __knexQueryUid: 'first' });
        if (scenario === 'capacity') database.emit('query', { __knexQueryUid: 'second' });
        if (scenario === 'disposal') observer.dispose();
        finish('success', 200);
      });
      const unobserved = events.filter(event => event.outcome === 'unobserved');
      expect(unobserved).to.have.length(1);
      expect(unobserved[0]).to.include({ durationMs: 0, timingMeasured: false, diagnosticCoverage: 'dropped' });
      observer.dispose();
    });
  }

  it('retains a valid measured zero for a successfully observed immediate query', () => {
    const { database, diagnostics, events, observer } = fixture();
    diagnostics.runRequest('status', '1'.repeat(32), finish => {
      const query = { __knexQueryUid: 'first' };
      database.emit('query', query);
      database.emit('query-response', undefined, query);
      finish('success', 200);
    });
    expect(events.find(event => event.stage === 'query-execution'))
      .to.include({ outcome: 'success', durationMs: 0, timingMeasured: true, diagnosticCoverage: 'observed' });
    observer.dispose();
  });

  it('isolates registration and hostile query-identity access failures from the database caller', () => {
    const database = Object.assign(new EventEmitter(), { client: { get pool() { throw new Error('private pool'); } } });
    const diagnostics = new StageTimingDiagnostics(true);
    expect(() => new DatabaseStageTiming(database as unknown as Knex, 'financial', diagnostics)).not.to.throw();
    let calls = 0;
    diagnostics.runRequest('status', '1'.repeat(32), finish => { calls++; finish('success'); });
    expect(calls).to.equal(1);
  });
});
