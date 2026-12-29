import { EventEmitter } from 'node:events';
import { expect } from 'chai';
import knex from 'knex';
import sinon from 'sinon';
import { RateLimitPoolDiagnostics } from '../../../src/db/RateLimitPoolDiagnostics.js';

function fixture() {
  const pool = Object.assign(new EventEmitter(), {
    numUsed: (): number => 0, numFree: (): number => 0,
    numPendingCreates: (): number => 1, numPendingAcquires: (): number => 0
  });
  const report = sinon.spy();
  const observer = new RateLimitPoolDiagnostics(pool, report);
  return { pool, report, observer };
}

function knexPoolFixture() {
  const database = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 2 }, acquireConnectionTimeout: 500 });
  const create = sinon.stub(database.client, 'acquireRawConnection');
  sinon.stub(database.client, 'destroyRawConnection').resolves();
  const pool = database.client.pool!;
  const report = sinon.spy();
  new RateLimitPoolDiagnostics(pool, report);
  return { database, pool, create, report };
}

describe('RateLimitPoolDiagnostics', () => {
  describe('failure observation', () => {
    it('retains bounded counts for a configured pool without exposing arbitrary values', () => {
      const { pool } = fixture();
      const report = sinon.spy();
      const observer = new RateLimitPoolDiagnostics(pool, report, 8);
      try {
        pool.numUsed = () => 8;
        pool.numFree = () => 0;
        pool.numPendingCreates = () => 0;
        pool.numPendingAcquires = () => 55;
        pool.emit('acquireFail', 1, new Error('private connection'));
        expect(report.firstCall.args[0]).to.deep.equal({
          event: 'acquisition', used: 8, free: 0, creating: 0, waiting: 55
        });
        pool.numUsed = () => 9;
        pool.emit('acquireFail', 2, {});
        expect(report.secondCall.args[0].used).to.equal(null);
      } finally {
        observer.dispose();
      }
    });

    it('observes a pending cold creation when the real Knex pool emits acquisition failure', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const { database, pool, create, report } = knexPoolFixture();
      let finishCreation!: (connection: object) => void;
      create.returns(new Promise<object>(resolve => { finishCreation = resolve; }));
      try {
        const failure = pool.acquire().promise.catch((error: unknown) => error);
        await clock.tickAsync(500);
        expect(await failure).to.be.instanceOf(Error);
        expect(create.calledOnce).to.equal(true);
        expect(report.calledOnce).to.equal(true);
        expect(report.firstCall.args[0]).to.deep.equal({
          event: 'acquisition', used: 0, free: 0, creating: 1, waiting: 1
        });
        expect(pool.numPendingAcquires()).to.equal(0);
      } finally {
        finishCreation({});
        await clock.tickAsync(0);
        await database.destroy();
        clock.restore();
      }
    });

    it('observes two occupied leases when the real Knex pool emits acquisition failure', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const { database, pool, create, report } = knexPoolFixture();
      create.callsFake(async () => ({}));
      const leases: object[] = [];
      try {
        leases.push(await pool.acquire().promise);
        leases.push(await pool.acquire().promise);
        const failure = pool.acquire().promise.catch((error: unknown) => error);
        await clock.tickAsync(500);
        expect(await failure).to.be.instanceOf(Error);
        expect(create.calledTwice).to.equal(true);
        expect(report.calledOnce).to.equal(true);
        expect(report.firstCall.args[0]).to.deep.equal({
          event: 'acquisition', used: 2, free: 0, creating: 0, waiting: 1
        });
        expect(pool.numPendingAcquires()).to.equal(0);
      } finally {
        leases.forEach(connection => pool.release(connection));
        await database.destroy();
        clock.restore();
      }
    });

    it('distinguishes cold creation from occupied leases without inspecting errors or identities', () => {
      const { pool, report } = fixture();
      const error = new Proxy({}, { get() { throw new Error('private credentials'); } });
      pool.emit('acquireFail', 999, error);
      expect(report.firstCall.args[0]).to.deep.equal({ event: 'acquisition', used: 0, free: 0, creating: 1, waiting: 0 });
      pool.numUsed = () => 2;
      pool.numPendingCreates = () => 0;
      pool.numPendingAcquires = () => 4;
      pool.emit('acquireFail', 888, error);
      expect(report.secondCall.args[0]).to.deep.equal({ event: 'acquisition', used: 2, free: 0, creating: 0, waiting: 4 });
      pool.emit('createFail', 777, error);
      expect(report.thirdCall.args[0].event).to.equal('creation');
      expect(JSON.stringify(report.args)).not.to.match(/private|999|888|777/);
    });

    it('does not observe successful requests, allocate timers or change pool configuration', () => {
      const { pool, report } = fixture();
      for (const event of ['acquireRequest', 'acquireSuccess', 'createRequest', 'createSuccess', 'release']) pool.emit(event, 1, {});
      expect(report.called).to.equal(false);
      expect(pool.eventNames().sort()).to.deep.equal(['acquireFail', 'createFail', 'poolDestroyRequest']);
    });

    it('exports unavailable counts as null rather than inventing zero or leaking accessor errors', () => {
      const { pool, report } = fixture();
      pool.numUsed = () => { throw new Error('private database'); };
      pool.numFree = () => NaN;
      pool.numPendingCreates = () => 3;
      pool.numPendingAcquires = () => 65;
      pool.emit('createFail', 1, {});
      expect(report.firstCall.args[0]).to.deep.equal({ event: 'creation', used: null, free: null, creating: null, waiting: null });
      for (const invalid of [-1, 0.5, Infinity]) {
        pool.numUsed = () => invalid;
        pool.emit('acquireFail', 1, {});
        expect(report.lastCall.args[0].used).to.equal(null);
      }
    });

    it('isolates report failures and preserves other native failure listeners', () => {
      const pool = fixture().pool;
      const nativeFailure = sinon.spy();
      pool.on('acquireFail', nativeFailure);
      new RateLimitPoolDiagnostics(pool, () => { throw new Error('private sink'); });
      expect(() => pool.emit('acquireFail', 1, {})).not.to.throw();
      expect(nativeFailure.calledOnce).to.equal(true);
    });

    it('writes only the fixed marker and bounded payload through its default sink', () => {
      const { pool } = fixture();
      const output = sinon.stub(console, 'warn');
      const observer = new RateLimitPoolDiagnostics(pool);
      try {
        pool.emit('createFail', 123, new Error('private database password'));
        expect(output.calledOnce).to.equal(true);
        expect(output.firstCall.args).to.deep.equal([
          'BILLING_RATE_LIMIT_POOL_FAILURE {"event":"creation","used":0,"free":0,"creating":1,"waiting":0}'
        ]);
      } finally {
        observer.dispose();
        output.restore();
      }
    });
  });

  describe('dispose', () => {
    it('removes only its listeners on pool destruction and is idempotent', () => {
      const { pool, observer, report } = fixture();
      const retained = sinon.spy();
      pool.on('createFail', retained);
      pool.emit('poolDestroyRequest', 1);
      observer.dispose();
      pool.emit('createFail', 2, {});
      expect(retained.calledOnce).to.equal(true);
      expect(report.called).to.equal(false);
      expect(pool.eventNames()).to.deep.equal(['createFail']);
    });
  });
});
