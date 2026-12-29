import { expect } from 'chai';
import sinon from 'sinon';
import { PostgresRateLimitExecutor } from '../../../src/http/limiting/PostgresRateLimitExecutor.js';
import { RateLimitStoreUnavailable } from '../../../src/http/limiting/RateLimitCounter.js';

describe('PostgresRateLimitExecutor', () => {
  describe('run', () => {
    it('reports only allowlisted failure categories without raw transport details', async () => {
      const diagnostic = sinon.spy();
      const executor = new PostgresRateLimitExecutor(64, 1500, diagnostic);
      for (const code of ['55P03', '57014', '57P01', 'private-code']) {
        await Promise.allSettled([executor.run(async () => {
          throw Object.assign(new Error('secret SQL and connection'), { code });
        })]);
      }
      expect(diagnostic.args.map(([value]) => value.reason)).to.deep.equal([
        'lock-timeout', 'statement-timeout', 'connection', 'unknown'
      ]);
      expect(JSON.stringify(diagnostic.args)).not.to.contain('secret');
      expect(JSON.stringify(diagnostic.args)).not.to.contain('private-code');
      await executor.shutdown();
    });

    it('retains the sanitized operation category on its returned unavailable error', async () => {
      const executor = new PostgresRateLimitExecutor();
      const [result] = await Promise.allSettled([executor.run(async () => {
        throw Object.assign(new Error('private SQL'), { code: '55P03' });
      })]);
      expect(result?.status).to.equal('rejected');
      if (result?.status === 'rejected') expect(result.reason.reason).to.equal('lock-timeout');
      await executor.shutdown();
    });

    it('preserves fixed reasons on the errors returned by closed, full and failed operations', async () => {
      const executor = new PostgresRateLimitExecutor(1);
      let release!: () => void;
      const held = executor.run(() => new Promise<void>(resolve => { release = resolve; }));
      await Promise.resolve();
      const [full] = await Promise.allSettled([executor.run(async () => 1)]);
      expect(full?.status).to.equal('rejected');
      if (full?.status === 'rejected') expect(full.reason.reason).to.equal('admission');
      else throw new Error('Expected full admission.');
      release();
      await held;

      for (const [error, expected] of [
        [new RateLimitStoreUnavailable(), 'store'],
        [Object.assign(new Error('private'), { code: '57014' }), 'statement-timeout'],
        [Object.assign(new Error('private'), { code: 'ECONNRESET' }), 'connection'],
        [Object.assign(new Error('private'), { name: 'KnexTimeoutError' }), 'acquisition']
      ] as const) {
        const [result] = await Promise.allSettled([executor.run(async () => { throw error; })]);
        expect(result?.status).to.equal('rejected');
        if (result?.status === 'rejected') expect(result.reason.reason).to.equal(expected);
        else throw new Error('Expected unavailable failure.');
      }
      await executor.shutdown();
      const [closed] = await Promise.allSettled([executor.run(async () => 1)]);
      expect(closed?.status).to.equal('rejected');
      if (closed?.status === 'rejected') expect(closed.reason.reason).to.equal('closed');
      else throw new Error('Expected closed admission.');
    });

    it('keeps deadline as the caller reason when a late operation failure finishes afterward', async () => {
      const clock = sinon.useFakeTimers();
      const executor = new PostgresRateLimitExecutor(1, 10);
      let rejectWork!: (error: Error) => void;
      const result = Promise.allSettled([executor.run(() => new Promise<void>((_resolve, reject) => { rejectWork = reject; }))]);
      try {
        await clock.tickAsync(11);
        const [first] = await result;
        if (first?.status !== 'rejected') throw new Error('Expected deadline.');
        expect(first.reason.reason).to.equal('deadline');
        const [full] = await Promise.allSettled([executor.run(async () => 1)]);
        expect(full?.status).to.equal('rejected');
        if (full?.status === 'rejected') expect(full.reason.reason).to.equal('admission');
        rejectWork(Object.assign(new Error('private late SQL'), { code: '55P03' }));
        await clock.tickAsync(0);
        expect(first.reason.reason).to.equal('deadline');
        expect(await executor.run(async () => 3)).to.equal(3);
      } finally {
        try {
          rejectWork?.(new Error('Synthetic fixture cleanup.'));
          await clock.tickAsync(0);
          await executor.shutdown();
        } finally {
          clock.restore();
        }
      }
    });

    it('returns the native failure before the deadline but reports deadline when settlement delays its rejection', async () => {
      const clock = sinon.useFakeTimers();
      const fast = new PostgresRateLimitExecutor(1, 10);
      let settle: (() => void) | undefined;
      const held = new PostgresRateLimitExecutor(1, 10, undefined, () => new Promise<void>(resolve => { settle = resolve; }));
      const failure = Object.assign(new Error('private SQL'), { code: '55P03' });
      try {
        const [before] = await Promise.allSettled([fast.run(async () => { throw failure; })]);
        expect(before?.status).to.equal('rejected');
        if (before?.status === 'rejected') expect(before.reason.reason).to.equal('lock-timeout');
        const delayed = Promise.allSettled([held.run(async () => { throw failure; })]);
        await clock.tickAsync(11);
        const [after] = await delayed;
        expect(after?.status).to.equal('rejected');
        if (after?.status === 'rejected') expect(after.reason.reason).to.equal('deadline');
        settle?.();
        await clock.tickAsync(0);
      } finally {
        settle?.();
        await Promise.all([fast.shutdown(), held.shutdown()]);
        clock.restore();
      }
    });

    it('normalizes malicious classifier properties and inherited map names to unknown without replay', async () => {
      const executor = new PostgresRateLimitExecutor();
      for (const property of ['name', 'code']) {
        const error = new Error('private message');
        Object.defineProperty(error, property, { get() { throw new Error('private getter'); } });
        const work = sinon.stub().rejects(error);
        const [result] = await Promise.allSettled([executor.run(work)]);
        expect(result?.status).to.equal('rejected');
        if (result?.status === 'rejected') expect(result.reason.reason).to.equal('unknown');
        expect(work.calledOnce).to.equal(true);
      }
      const [result] = await Promise.allSettled([executor.run(async () => {
        throw Object.assign(new Error('private'), { code: 'toString' });
      })]);
      expect(result?.status).to.equal('rejected');
      if (result?.status === 'rejected') expect(result.reason.reason).to.equal('unknown');
      await executor.shutdown();
    });

    it('isolates observer failure from operation semantics', async () => {
      const executor = new PostgresRateLimitExecutor(64, 1500, () => { throw new Error('observer'); });
      const [result] = await Promise.allSettled([executor.run(async () => { throw new Error('transport'); })]);
      expect(result?.status).to.equal('rejected');
      if (result?.status === 'rejected') expect(String(result.reason)).not.to.contain('observer');
      expect(await executor.run(async () => 1)).to.equal(1);
      await executor.shutdown();
    });

    it('retains an expired caller slot until its actual operation settles', async () => {
      const clock = sinon.useFakeTimers();
      const diagnostic = sinon.spy();
      const executor = new PostgresRateLimitExecutor(1, 10, diagnostic);
      let complete!: () => void;
      let signal: AbortSignal | undefined;
      const results = Promise.allSettled([executor.run(value => {
        signal = value;
        return new Promise<void>(resolve => { complete = resolve; });
      })]);
      try {
        await clock.tickAsync(11);
        expect((await results)[0]?.status).to.equal('rejected');
        expect(signal?.aborted).to.equal(true);
        expect((await Promise.allSettled([executor.run(async () => 2)]))[0]?.status).to.equal('rejected');
        complete();
        await clock.tickAsync(0);
        expect(diagnostic.args.map(([value]) => value.reason)).to.deep.equal(['deadline', 'admission']);
        expect(await executor.run(async () => 3)).to.equal(3);
      } finally {
        await executor.shutdown();
        clock.restore();
      }
    });

    it('sanitizes transport failures and never retries the operation', async () => {
      const executor = new PostgresRateLimitExecutor();
      const operation = sinon.stub().rejects(new Error('secret transport detail'));
      const [result] = await Promise.allSettled([executor.run(operation)]);
      expect(result?.status).to.equal('rejected');
      if (result?.status === 'rejected') expect(String(result.reason)).not.to.contain('secret');
      expect(operation.calledOnce).to.equal(true);
      await executor.shutdown();
    });

    it('classifies a pool acquisition timeout without exposing its message', async () => {
      const diagnostic = sinon.spy();
      const executor = new PostgresRateLimitExecutor(64, 1500, diagnostic);
      const error = Object.assign(new Error('private connection'), { name: 'KnexTimeoutError' });
      await Promise.allSettled([executor.run(async () => { throw error; })]);
      expect(diagnostic.firstCall.args[0].reason).to.equal('acquisition');
      await executor.shutdown();
    });
  });

  describe('shutdown', () => {
    it('keeps failed admission occupied until transport cleanup actually settles', async () => {
      let close!: () => void;
      const cleanup = new Promise<void>(resolve => { close = resolve; });
      const settle = sinon.stub().returns(cleanup);
      const executor = new PostgresRateLimitExecutor(1, 1500, undefined, settle);
      const result = Promise.allSettled([executor.run(async () => { throw new Error('synthetic transport'); })]);
      await Promise.resolve();
      await Promise.resolve();

      expect((await Promise.allSettled([executor.run(async () => 1)]))[0]?.status).to.equal('rejected');
      let stopped = false;
      const stopping = executor.shutdown().then(() => { stopped = true; });
      expect(stopped).to.equal(false);
      close();
      await result;
      await stopping;
      expect(settle.firstCall.args).to.deep.equal([true]);
      expect(stopped).to.equal(true);
    });

    it('waits for underlying operations and prevents fresh admission', async () => {
      const executor = new PostgresRateLimitExecutor();
      let complete!: () => void;
      const pending = executor.run(() => new Promise<void>(resolve => { complete = resolve; }));
      await Promise.resolve();
      let closed = false;
      const stopping = executor.shutdown().then(() => { closed = true; });
      expect((await Promise.allSettled([executor.run(async () => 1)]))[0]?.status).to.equal('rejected');
      expect(closed).to.equal(false);
      complete();
      await Promise.all([pending, stopping]);
      expect(closed).to.equal(true);
    });
  });
});
