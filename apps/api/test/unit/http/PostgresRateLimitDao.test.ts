import { expect } from 'chai';
import sinon from 'sinon';
import type { Knex } from 'knex';
import { PostgresRateLimitDao } from '../../../src/http/limiting/PostgresRateLimitDao.js';
import { PostgresRateLimitExecutor } from '../../../src/http/limiting/PostgresRateLimitExecutor.js';

describe('PostgresRateLimitDao', () => {
  describe('probe', () => {
    it('does not start capability queries after its operation has been cancelled', async () => {
      const database = { raw: sinon.stub() } as unknown as Knex;
      const executor = sinon.createStubInstance(PostgresRateLimitExecutor);
      executor.run.callsFake(work => work(AbortSignal.abort()));
      const dao = new PostgresRateLimitDao(database, executor, 'test');

      const [result] = await Promise.allSettled([dao.probe('a'.repeat(64))]);

      expect(result?.status).to.equal('rejected');
      const reason = result?.status === 'rejected' ? result.reason : undefined;
      expect(reason).to.be.instanceOf(DOMException);
      expect((reason as DOMException).name).to.equal('AbortError');
      expect((database.raw as sinon.SinonStub).notCalled).to.equal(true);
    });
  });

  describe('increment', () => {
    const lockTimeout = () => Object.assign(new Error('confirmed statement rollback'), { code: '55P03' });
    const updated = { rows: [{ hits: '1', remaining_ms: '60000', state: 'updated' }] };

    function fixture(signal = new AbortController().signal, transaction = false) {
      const raw = sinon.stub();
      const database = { raw, isTransaction: transaction } as unknown as Knex;
      const executor = sinon.createStubInstance(PostgresRateLimitExecutor);
      executor.run.callsFake(work => work(signal));
      return { raw, executor, dao: new PostgresRateLimitDao(database, executor, 'test') };
    }

    it('retries one confirmed rolled-back fast update inside the same executor invocation', async () => {
      const { raw, executor, dao } = fixture();
      raw.onFirstCall().rejects(lockTimeout());
      raw.onSecondCall().resolves(updated);
      expect((await dao.increment('account', 'a'.repeat(64), 60000)).totalHits).to.equal(1);
      expect(raw.callCount).to.equal(2);
      expect(raw.firstCall.args).to.deep.equal(raw.secondCall.args);
      expect(executor.run.callCount).to.equal(1);
      expect(executor.settleFailedStatement.callCount).to.equal(1);
    });

    it('retries only the failed admission statement, not the preceding update', async () => {
      const { raw, dao } = fixture();
      raw.onFirstCall().resolves({ rows: [] });
      raw.onSecondCall().rejects(lockTimeout());
      raw.onThirdCall().resolves(updated);
      expect((await dao.increment('account', 'a'.repeat(64), 60000)).totalHits).to.equal(1);
      expect(raw.callCount).to.equal(3);
      expect(raw.secondCall.args).to.deep.equal(raw.thirdCall.args);
    });

    it('shares one retry budget across update and admission', async () => {
      const { raw, dao } = fixture();
      const final = lockTimeout();
      raw.onFirstCall().rejects(lockTimeout());
      raw.onSecondCall().resolves({ rows: [] });
      raw.onThirdCall().rejects(final);
      const [result] = await Promise.allSettled([dao.increment('account', 'a'.repeat(64), 60000)]);
      expect(result).to.deep.equal({ status: 'rejected', reason: final });
      expect(raw.callCount).to.equal(3);
    });

    for (const error of [Object.assign(new Error('statement'), { code: '57014' }),
      Object.assign(new Error('connection'), { code: 'ECONNRESET' }), new Error('55P03'),
      new Error('wrapped', { cause: lockTimeout() }), { code: '55P03' },
      Object.assign(new Error('wrapped code', { cause: new Error('cause') }), { code: '55P03' })]) {
      it(`does not retry unconfirmed or wrapped error ${error instanceof Error ? error.message : 'non-error'}`, async () => {
        const { raw, dao } = fixture();
        raw.rejects(error);
        const [result] = await Promise.allSettled([dao.increment('account', 'a'.repeat(64), 60000)]);
        expect(result).to.deep.equal({ status: 'rejected', reason: error });
        expect(raw.callCount).to.equal(1);
      });
    }

    it('does not retry inside an ambient Knex transaction', async () => {
      const { raw, dao } = fixture(undefined, true);
      raw.rejects(lockTimeout());
      expect((await Promise.allSettled([dao.increment('account', 'a'.repeat(64), 60000)]))[0]?.status).to.equal('rejected');
      expect(raw.callCount).to.equal(1);
    });

    it('does not dispatch when already aborted', async () => {
      const { raw, dao } = fixture(AbortSignal.abort());
      await Promise.allSettled([dao.increment('account', 'a'.repeat(64), 60000)]);
      expect(raw.callCount).to.equal(0);
    });

    it('rechecks the original abort signal after a confirmed rollback before retry', async () => {
      const cancellation = new AbortController();
      const { raw, dao } = fixture(cancellation.signal);
      raw.callsFake(async () => { cancellation.abort(); throw lockTimeout(); });
      const [result] = await Promise.allSettled([dao.increment('account', 'a'.repeat(64), 60000)]);
      expect(result?.status).to.equal('rejected');
      expect(raw.callCount).to.equal(1);
    });

    it('does not restart the original executor deadline for its one statement retry', async () => {
      const clock = sinon.useFakeTimers();
      const raw = sinon.stub();
      raw.onFirstCall().callsFake(() => new Promise((_resolve, reject) => setTimeout(() => reject(lockTimeout()), 800)));
      raw.onSecondCall().callsFake(() => new Promise(resolve => setTimeout(() => resolve(updated), 800)));
      const executor = new PostgresRateLimitExecutor(1, 1500);
      const dao = new PostgresRateLimitDao({ raw } as unknown as Knex, executor, 'test');
      try {
        const result = Promise.allSettled([dao.increment('account', 'a'.repeat(64), 60000)]);
        await clock.tickAsync(1500);
        expect((await result)[0]?.status).to.equal('rejected');
        expect(raw.callCount).to.equal(2);
        await clock.tickAsync(100);
        await executor.shutdown();
      } finally {
        clock.restore();
      }
    });

    it('does not retry a failed transport settlement', async () => {
      const { raw, executor, dao } = fixture();
      raw.rejects(lockTimeout());
      const failure = new Error('settlement failed');
      executor.settleFailedStatement.rejects(failure);
      const [result] = await Promise.allSettled([dao.increment('account', 'a'.repeat(64), 60000)]);
      expect(result).to.deep.equal({ status: 'rejected', reason: failure });
      expect(raw.callCount).to.equal(1);
      expect(executor.settleFailedStatement.callCount).to.equal(1);
    });

    it('rechecks cancellation after transport settlement before dispatching again', async () => {
      const cancellation = new AbortController();
      const { raw, executor, dao } = fixture(cancellation.signal);
      raw.rejects(lockTimeout());
      executor.settleFailedStatement.callsFake(async () => { cancellation.abort(); });
      await Promise.allSettled([dao.increment('account', 'a'.repeat(64), 60000)]);
      expect(raw.callCount).to.equal(1);
      expect(executor.settleFailedStatement.callCount).to.equal(1);
    });

    it('retains the original admission and deadline while failed-statement settlement is unresolved', async () => {
      const clock = sinon.useFakeTimers();
      let release!: () => void;
      const settling = new Promise<void>(resolve => { release = resolve; });
      const settlement = sinon.stub();
      settlement.onFirstCall().returns(settling);
      settlement.onSecondCall().resolves();
      const executor = new PostgresRateLimitExecutor(1, 1500, undefined, settlement);
      const raw = sinon.stub().rejects(lockTimeout());
      const dao = new PostgresRateLimitDao({ raw } as unknown as Knex, executor, 'test');
      try {
        const original = Promise.allSettled([dao.increment('account', 'a'.repeat(64), 60000)]);
        await clock.tickAsync(0);
        expect(settlement.firstCall.args).to.deep.equal([true]);
        expect((await Promise.allSettled([dao.increment('account', 'b'.repeat(64), 60000)]))[0]?.status).to.equal('rejected');
        await clock.tickAsync(1500);
        expect((await original)[0]?.status).to.equal('rejected');
        expect((await Promise.allSettled([dao.increment('account', 'c'.repeat(64), 60000)]))[0]?.status).to.equal('rejected');
        expect(raw.callCount).to.equal(1);
        release();
        await executor.shutdown();
        expect(raw.callCount).to.equal(1);
        expect(settlement.callCount).to.equal(2);
      } finally {
        release();
        await executor.shutdown();
        clock.restore();
      }
    });

    it('does not access SQL when the operation bulkhead rejects admission', async () => {
      const database = { raw: sinon.stub() } as unknown as Knex;
      const executor = sinon.createStubInstance(PostgresRateLimitExecutor);
      executor.run.rejects(new Error('bounded admission rejected'));
      const dao = new PostgresRateLimitDao(database, executor, 'test');

      const [result] = await Promise.allSettled([dao.increment('account', 'a'.repeat(64), 60000)]);

      expect(result?.status).to.equal('rejected');
      expect((database.raw as sinon.SinonStub).notCalled).to.equal(true);
    });
  });
});
