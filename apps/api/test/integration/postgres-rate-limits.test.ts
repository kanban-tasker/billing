import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { TLSSocket } from 'node:tls';
import { Socket } from 'node:net';
import type { Client } from 'pg';
import { expect } from 'chai';
import sinon from 'sinon';
import express from 'express';
import rateLimit, { type Options, type Store } from 'express-rate-limit';
import request from 'supertest';
import knex, { type Knex } from 'knex';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { disposableRestartServer } from './fixtures/rate-limit-postgres-restart.js';
import { RateLimitPostgresProxy } from './fixtures/rate-limit-postgres-proxy.js';
import { RateLimitPostgresTlsProxy } from './fixtures/rate-limit-postgres-tls.js';
import { LoadLockSampler, createLoadDiagnosticsDatabase } from './fixtures/load-lock-sampler.js';
import { BillingApiConfigSchema } from '../../src/config/schema.js';
import { BillingRateLimitRuntime } from '../../src/http/limiting/BillingRateLimitRuntime.js';
import { PostgresRateLimitDao } from '../../src/http/limiting/PostgresRateLimitDao.js';
import { PostgresRateLimitExecutor, type RateLimitFailureDiagnostic } from '../../src/http/limiting/PostgresRateLimitExecutor.js';
import { PostgresRateLimitStore } from '../../src/http/limiting/PostgresRateLimitStore.js';
import { createErrorHandler } from '../../src/http/errors.js';
import { rateLimitConfiguration } from '../../src/http/limiting/RateLimitConfiguration.js';
import { createRateLimitDatabase, rateLimitApplicationName } from '../../src/db/RateLimitDatabase.js';
import { RateLimitPostgresTransport, RATE_LIMIT_IO_INACTIVITY_MS } from '../../src/db/RateLimitPostgresTransport.js';
import { acquirePoolLeases } from '../fixtures/acquire-pool-leases.js';

const url = process.env.INTEGRITY_DATABASE_URL;

(url ? describe : describe.skip)('PostgreSQL rate limits', function () {
  this.timeout(15000);
  let fixture: Awaited<ReturnType<typeof disposableDatabase>>;
  let first: PostgresRateLimitDao;
  let second: PostgresRateLimitDao;
  let executors: PostgresRateLimitExecutor[];
  let runtimes: BillingRateLimitRuntime[];
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    // Mocha can run afterEach while this attempt is still acquiring its database.
    let ended = false;
    let database: typeof fixture | undefined;
    const ownedExecutors: PostgresRateLimitExecutor[] = [];
    const ownedRuntimes: BillingRateLimitRuntime[] = [];
    cleanup = async () => {
      ended = true;
      if (!database) return;
      try {
        await Promise.all(ownedRuntimes.map(runtime => runtime.shutdown()));
      } finally {
        try {
          await Promise.all(ownedExecutors.map(executor => executor.shutdown()));
        } finally {
          await database.cleanup();
        }
      }
    };

    database = await disposableDatabase('pg', url);
    if (ended) return database.cleanup();
    fixture = database;
    runtimes = ownedRuntimes;
    executors = ownedExecutors;
    executors.push(new PostgresRateLimitExecutor());
    executors.push(new PostgresRateLimitExecutor());
    first = new PostgresRateLimitDao(fixture.first, executors[0]!, 'acceptance');
    second = new PostgresRateLimitDao(fixture.second, executors[1]!, 'acceptance');
    await first.prepare();
    if (ended) return;
    // Most focused SQL tests simulate an already-matured, internally consistent
    // marker. Process acceptance separately waits the actual initial 60 seconds.
    await fixture.first('rate_limit_partitions').update({ damaged: false,
      recovery_until: fixture.first.raw("clock_timestamp() - interval '1 second'") });
  });

  afterEach(() => cleanup());

  const digest = (key: string) => createHash('sha256').update(key).digest('hex');
  const increment = (dao: PostgresRateLimitDao, key = 'a', windowMs = 60000, budget = 'account') =>
    dao.increment(budget, digest(key), windowMs);

  for (const operation of ['INSERT', 'UPDATE'] as const) {
    it(`retries one direct rolled-back 55P03 after attempted counter ${operation} without double counting`, async () => {
      const key = 'confirmed-rollback';
      if (operation === 'UPDATE') await increment(first, key);
      await fixture.first.raw('CREATE SEQUENCE counter_retry_attempts');
      const schema = (await fixture.first.raw('SELECT current_schema() AS name')).rows[0].name as string;
      expect(schema).to.match(/^acceptance_[a-f0-9]{32}$/);
      await fixture.first.raw(`CREATE FUNCTION reject_first_counter_mutation() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN
          IF NEW.digest = '${digest(key)}' AND pg_catalog.nextval('${schema}.counter_retry_attempts') = 1 THEN
            RAISE EXCEPTION 'Injected confirmed statement rollback' USING ERRCODE = '55P03';
          END IF;
          RETURN NEW;
        END $$`);
      await fixture.first.raw(`CREATE TRIGGER reject_counter_mutation AFTER ${operation} ON rate_limit_counters
        FOR EACH ROW EXECUTE FUNCTION reject_first_counter_mutation()`);

      const sockets: Socket[] = [];
      const transport = new RateLimitPostgresTransport(() => {
        const socket = new Socket();
        sockets.push(socket);
        return socket;
      });
      const database = createRateLimitDatabase({ ...fixture.first.client.config, connection: { connectionString: url } }, 'acceptance', transport);
      const executor = new PostgresRateLimitExecutor(1, 1500, undefined, include => transport.settle(include));
      const dao = new PostgresRateLimitDao(database, executor, 'acceptance');
      let statements = 0;
      database.on('query', (query: { sql: string }) => {
        if (query.sql.startsWith('WITH locked AS MATERIALIZED') || query.sql.includes('SELECT * FROM billing_rate_limit_admit_counter')) {
          statements++;
          if (statements === (operation === 'UPDATE' ? 2 : 3)) expect(sockets[0]!.destroyed).to.equal(true);
        }
      });
      try {
        const result = await increment(dao, key);
        const expected = operation === 'UPDATE' ? 2 : 1;
        expect(result.totalHits).to.equal(expected);
        expect(sockets).to.have.length(2);
        expect(sockets[0]!.closed).to.equal(true);
        expect(database.client.pool.numUsed()).to.equal(0);
        expect((await fixture.first('rate_limit_counters').where({ digest: digest(key) }).first()).hits).to.equal(String(expected));
        expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).occupied).to.equal(1);
        expect((await fixture.first.raw('SELECT last_value FROM counter_retry_attempts')).rows[0].last_value).to.equal('2');
      } finally {
        await executor.shutdown();
        await transport.shutdown();
        await database.destroy();
      }
    });
  }

  it('retries a transient row lock only after its first direct rejection and succeeds once', async () => {
    await increment(first, 'transient-lock');
    const transport = new RateLimitPostgresTransport();
    const database = createRateLimitDatabase({ ...fixture.second.client.config, connection: { connectionString: url } }, 'acceptance', transport);
    const executor = new PostgresRateLimitExecutor(1, 1500, undefined, include => transport.settle(include));
    const dao = new PostgresRateLimitDao(database, executor, 'acceptance');
    const blocker = await fixture.first.transaction();
    let statements = 0;
    let rejections = 0;
    let release: Promise<unknown> | undefined;
    database.on('query-error', (error: { code?: string }) => {
      if (error.code === '55P03') rejections++;
    });
    database.on('query', (query: { sql: string }) => {
      if (!query.sql.startsWith('WITH locked AS MATERIALIZED')) return;
      statements++;
      if (statements === 2) {
        expect(rejections).to.equal(1);
        release = blocker.rollback();
      }
    });
    try {
      await blocker('rate_limit_counters').where({ digest: digest('transient-lock') }).forUpdate().first();
      expect((await increment(dao, 'transient-lock')).totalHits).to.equal(2);
      await release;
      expect(statements).to.equal(2);
      expect(rejections).to.equal(1);
      expect((await fixture.first('rate_limit_counters').where({ digest: digest('transient-lock') }).first()).hits).to.equal('2');
    } finally {
      if (!release) await blocker.rollback();
      await executor.shutdown();
      await transport.shutdown();
      await database.destroy();
    }
  });

  it('keeps a persistent lock rejection bounded and the next account independent after one retry', async () => {
    await increment(first, 'held-counter');
    await increment(first, 'independent-counter');
    const transport = new RateLimitPostgresTransport();
    const database = createRateLimitDatabase({ ...fixture.second.client.config, connection: { connectionString: url } }, 'acceptance', transport);
    const failures: RateLimitFailureDiagnostic[] = [];
    const executor = new PostgresRateLimitExecutor(64, 1500, value => failures.push(value), include => transport.settle(include));
    const dao = new PostgresRateLimitDao(database, executor, 'acceptance');
    const blocker = await fixture.first.transaction();
    let attempts = 0;
    database.on('query', (query: { sql: string }) => {
      if (query.sql.startsWith('WITH locked AS MATERIALIZED')) attempts++;
    });
    try {
      await blocker('rate_limit_counters').where({ digest: digest('held-counter') }).forUpdate().first();
      const started = performance.now();
      const [result] = await Promise.allSettled([increment(dao, 'held-counter')]);
      expect(result?.status).to.equal('rejected');
      expect(performance.now() - started).to.be.lessThan(2000);
      expect(attempts).to.equal(2);
      expect(failures.map(value => value.reason)).to.deep.equal(['lock-timeout']);
      expect((await increment(dao, 'independent-counter')).totalHits).to.equal(2);
      expect((await fixture.second('rate_limit_counters').where({ digest: digest('held-counter') }).first()).hits).to.equal('1');
    } finally {
      await blocker.rollback();
      await executor.shutdown();
      await transport.shutdown();
      await database.destroy();
    }
  });

  it('does not retry an uncertain acknowledgement after a committed counter mutation', async () => {
    await increment(first, 'lost-acknowledgement');
    const raw = fixture.first.raw.bind(fixture.first);
    let mutations = 0;
    const injected = sinon.stub(fixture.first, 'raw').callsFake((...arguments_: Parameters<Knex['raw']>) => {
      const query = raw(...arguments_);
      if (String(arguments_[0]).startsWith('WITH locked AS MATERIALIZED')) {
        return query.then(() => {
          mutations++;
          throw Object.assign(new Error('Injected lost acknowledgement'), { code: 'ECONNRESET' });
        }) as unknown as ReturnType<Knex['raw']>;
      }
      return query;
    });
    try {
      expect((await Promise.allSettled([increment(first, 'lost-acknowledgement')]))[0]?.status).to.equal('rejected');
      expect(mutations).to.equal(1);
    } finally {
      injected.restore();
    }
    expect((await fixture.first('rate_limit_counters').where({ digest: digest('lost-acknowledgement') }).first()).hits).to.equal('2');
  });

  it('counts each attempt across independent connections and isolates budgets', async () => {
    const values = await Promise.all(Array.from({ length: 40 }, (_, index) => increment(index % 2 ? first : second)));
    expect(values.map(value => value.totalHits).sort((a, b) => a - b))
      .to.deep.equal(Array.from({ length: 40 }, (_, index) => index + 1));
    expect((await increment(second, 'a', 60000, 'catalog')).totalHits).to.equal(1);
    expect((await increment(first, 'b')).totalHits).to.equal(1);
    const counters = await fixture.first('rate_limit_counters');
    expect(counters).to.have.length(3);
    expect(counters.every(row => /^[a-f0-9]{64}$/.test(row.digest))).to.equal(true);
  });

  it('keeps expiry fixed after first hit and starts a fresh window after expiry', async () => {
    await fixture.first('rate_limit_partitions').where({ budget: 'account' }).update({ window_ms: 5000 });
    await increment(first, 'a', 5000);
    const prior = await fixture.first('rate_limit_counters').first('reset_at');
    await increment(second, 'a', 5000);
    const current = await fixture.first('rate_limit_counters').first('reset_at');
    expect(current.reset_at.getTime()).to.equal(prior.reset_at.getTime());
    await fixture.first('rate_limit_counters').update({ reset_at: new Date(Date.now() - 1000) });
    const fresh = await increment(first, 'a', 5000);
    expect(fresh.totalHits).to.equal(1);
    expect(fresh.remainingMs).to.be.within(4900, 5000);
    expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).occupied).to.equal(1);
    await first.resetKey('account', digest('a'));
    expect(await fixture.first('rate_limit_counters')).to.have.length(0);
  });

  it('counts rejected HTTP attempts and preserves shared retry headers', async () => {
    const stores = [first, second].map(dao => new PostgresRateLimitStore(dao, 'acceptance', 'account'));
    const apps = stores.map(store => {
      const app = express();
      app.use(rateLimit({ store, windowMs: 60000, limit: 2, standardHeaders: true, legacyHeaders: false }));
      app.get('/', (_req, res) => res.sendStatus(200));
      return app;
    });
    await request(apps[0]!).get('/').expect(200);
    await request(apps[1]!).get('/').expect(200);
    const rejected = await request(apps[0]!).get('/').expect(429);
    await request(apps[1]!).get('/').expect(429);
    expect(Number(rejected.headers['retry-after'])).to.be.within(1, 60);
    expect((await fixture.first('rate_limit_counters').first()).hits).to.equal('4');
  });

  it('saturates decrements without changing expiry and resets only the requested key', async () => {
    await increment(first);
    await increment(first, 'b');
    const old = await fixture.first('rate_limit_counters').where({ digest: digest('a') }).first('reset_at');
    await first.decrement('account', digest('a'));
    await second.decrement('account', digest('a'));
    const zero = await fixture.first('rate_limit_counters').where({ digest: digest('a') }).first();
    expect(zero.hits).to.equal('0');
    expect(zero.reset_at.getTime()).to.equal(old.reset_at.getTime());
    await first.resetKey('account', digest('a'));
    expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).occupied).to.equal(1);
    expect((await increment(second, 'a')).totalHits).to.equal(1);
    expect((await increment(second, 'b')).totalHits).to.equal(2);
    await first.decrement('account', digest('missing'));
    expect(await fixture.first('rate_limit_counters')).to.have.length(2);
  });

  it('enforces cardinality atomically and does not evict active windows', async () => {
    await fixture.first('rate_limit_partitions').update({ maximum: 4 });
    first = new PostgresRateLimitDao(fixture.first, executors[0]!, 'acceptance', 4);
    second = new PostgresRateLimitDao(fixture.second, executors[1]!, 'acceptance', 4);
    const values = await Promise.allSettled(Array.from({ length: 12 }, (_, index) =>
      increment(index % 2 ? first : second, `key-${index}`)));
    expect(values.filter(value => value.status === 'fulfilled')).to.have.length(4);
    expect(await fixture.first('rate_limit_counters')).to.have.length(4);
    const retained = await fixture.first('rate_limit_counters').first();
    expect((await first.increment('account', retained.digest, 60000)).totalHits).to.equal(2);
    expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).occupied).to.equal(4);
  });

  it('admits concurrent new callers without holding partition locks across simulated network round trips', async () => {
    const database = createRateLimitDatabase({ ...fixture.first.client.config,
      connection: { connectionString: url } }, 'acceptance');
    const failures: RateLimitFailureDiagnostic[] = [];
    const executor = new PostgresRateLimitExecutor(64, 1500, value => failures.push(value));
    const dao = new PostgresRateLimitDao(database, executor, 'acceptance');
    const responseDelay = await delayOwnedDatabaseReplies(database);

    try {
      const results = await Promise.allSettled([increment(dao, 'network-a'), increment(dao, 'network-b')]);

      expect(failures).to.deep.equal([]);
      expect(results.map(result => result.status === 'fulfilled' ? result.value.totalHits : 'unavailable'))
        .to.deep.equal([1, 1]);
      expect(await fixture.first('rate_limit_counters')).to.have.length(2);
      expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).occupied).to.equal(2);
      expect((await increment(dao, 'network-a')).totalHits).to.equal(2);
      expect(database.client.pool.numUsed()).to.equal(0);
      expect(database.client.pool.numPendingAcquires()).to.equal(0);
    } finally {
      responseDelay.restore();
      await executor.shutdown();
      await database.destroy();
    }
  });

  it('prepares and maintains partitions without client round trips inside their locks', async () => {
    const database = createRateLimitDatabase({ ...fixture.first.client.config,
      connection: { connectionString: url } }, 'acceptance');
    const failures: RateLimitFailureDiagnostic[] = [];
    const executor = new PostgresRateLimitExecutor(64, 1500, value => failures.push(value));
    const dao = new PostgresRateLimitDao(database, executor, 'acceptance');
    const responseDelay = await delayOwnedDatabaseReplies(database);

    try {
      await Promise.all([dao.prepare(), dao.prepare()]);
      await increment(dao, 'cleanup-latency');
      await fixture.first('rate_limit_counters').update({ reset_at: new Date(Date.now() - 1000) });
      await Promise.all([dao.cleanup('account', 500), dao.resetKey('account', digest('cleanup-latency')), dao.prepare()]);

      expect(failures).to.deep.equal([]);
      expect(await fixture.first('rate_limit_counters')).to.have.length(0);
      const partitions = await fixture.first('rate_limit_partitions');
      expect(partitions).to.have.length(11);
      expect(partitions.every(partition => !partition.damaged && partition.occupied === 0)).to.equal(true);
      expect(database.client.pool.numUsed()).to.equal(0);
    } finally {
      responseDelay.restore();
      await executor.shutdown();
      await database.destroy();
    }
  });

  it('does not decrement a counter that expires while waiting for an unchanged row lock', async () => {
    const running = runtime('postgres');
    await running.start();
    const store = running.store('account');
    await store.increment('decrement-expiry');
    await store.increment('decrement-expiry');
    await fixture.first('rate_limit_counters').update({ reset_at: fixture.first.raw('clock_timestamp() + make_interval(secs => 0.15)') });
    const before = await fixture.first('rate_limit_counters').first('reset_at');
    const blocker = await fixture.first.transaction();
    await blocker('rate_limit_counters').forUpdate().first();
    const pending = Promise.resolve(store.decrement('decrement-expiry')).then(() => 'completed', () => 'unavailable');
    try {
      await waitingLimiter(fixture.second, rateLimitApplicationName('acceptance'));
      const moment = await fixture.second.raw('SELECT greatest(0, extract(epoch FROM (reset_at - clock_timestamp())) * 1000) AS milliseconds FROM rate_limit_counters');
      await new Promise(resolve => setTimeout(resolve, Number(moment.rows[0].milliseconds) + 30));
      const expired = await fixture.second.raw('SELECT reset_at <= clock_timestamp() AS expired FROM rate_limit_counters');
      expect(expired.rows[0].expired).to.equal(true);
    } finally {
      await blocker.rollback();
    }
    expect(await pending).to.equal('completed');
    const retained = await fixture.first('rate_limit_counters').first();
    expect(retained.hits).to.equal('2');
    expect(retained.reset_at.getTime()).to.equal(before.reset_at.getTime());
    expect((await store.increment('decrement-expiry')).totalHits).to.equal(1);
  });

  it('reconciles newly committed counters using a fresh snapshot after waiting for the partition lock', async () => {
    // This fixture isolates MVCC visibility, not production lock rejection.
    // Observer/CI scheduling has a bounded three-second lock watchdog; the
    // separate runtime lock test still verifies the unchanged 250ms limit.
    const connection = new URL(url!);
    connection.searchParams.set('options', '-c lock_timeout=3000 -c statement_timeout=4000');
    connection.searchParams.set('application_name', rateLimitApplicationName('snapshot-fixture'));
    const database = knex({ ...fixture.second.client.config, connection: connection.toString(),
      pool: { min: 0, max: 1 }, acquireConnectionTimeout: 1000 });
    const executor = new PostgresRateLimitExecutor(64, 5000);
    const dao = new PostgresRateLimitDao(database, executor, 'acceptance');
    const owner = await fixture.first.transaction();
    await owner('rate_limit_partitions').where({ budget: 'account' }).forUpdate().first();
    await owner('rate_limit_counters').insert({ namespace: 'acceptance', budget: 'account',
      digest: digest('committed-owner'), hits: 1, clock_at: owner.raw('clock_timestamp()'),
      reset_at: owner.raw("clock_timestamp() + interval '60 seconds'") });
    await owner('rate_limit_partitions').where({ budget: 'account' }).increment('occupied', 1);

    const waiting = increment(dao, 'waiting-caller');
    try {
      await waitingLimiter(fixture.second, rateLimitApplicationName('snapshot-fixture'));
      await owner.commit();

      expect((await waiting).totalHits).to.equal(1);
      expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).damaged).to.equal(false);
      expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).occupied).to.equal(2);
      expect(await fixture.first('rate_limit_counters')).to.have.length(2);
      expect((await increment(dao, 'committed-owner')).totalHits).to.equal(2);
    } finally {
      if (!owner.isCompleted()) await owner.rollback();
      await Promise.allSettled([waiting]);
      await executor.shutdown();
      await database.destroy();
    }
  });

  it('prunes bounded expired rows without removing active rows and recovers capacity', async () => {
    for (const key of ['a', 'b', 'c', 'd']) await increment(first, key);
    await fixture.first('rate_limit_counters').whereNot({ digest: digest('d') })
      .update({ reset_at: new Date(Date.now() - 1000) });
    expect(await first.cleanup('account', 2)).to.equal(2);
    expect(await second.cleanupNext(2)).to.equal(1);
    expect(await fixture.first('rate_limit_counters')).to.have.length(1);
    expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).occupied).to.equal(1);
    expect((await increment(second, 'new')).totalHits).to.equal(1);
    expect((await increment(first, 'd')).totalHits).to.equal(2);
  });

  it('retains a fresh window when expiry cleanup races an independent increment', async () => {
    await increment(first);
    for (let attempt = 0; attempt < 20; attempt++) {
      await fixture.first('rate_limit_counters').update({ reset_at: new Date(Date.now() - 1000) });
      const [fresh] = await Promise.all([increment(second), first.cleanup('account')]);
      expect(fresh.totalHits).to.equal(1);
      expect((await increment(first)).totalHits).to.equal(2);
      expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).occupied).to.equal(1);
      expect(await fixture.first('rate_limit_counters')).to.have.length(1);
    }
  });

  it('retains unexpired windows through connection replacement', async () => {
    await increment(first);
    await executors[0]!.shutdown();
    await fixture.first.destroy();
    expect((await increment(second)).totalHits).to.equal(2);
  });

  it('reuses a healthy idle connection without cold admission or double-charging its counter', async function () {
    this.timeout(5000);
    const transport = new RateLimitPostgresTransport();
    const database = createRateLimitDatabase({ ...fixture.first.client.config,
      connection: { connectionString: url } }, 'acceptance', transport);
    const executor = new PostgresRateLimitExecutor(64, 1500, undefined,
      includeInitialization => transport.settle(includeInitialization));
    const dao = new PostgresRateLimitDao(database, executor, 'acceptance');

    try {
      expect((await increment(dao, 'idle-reuse')).totalHits).to.equal(1);
      const original = await database.client.acquireConnection() as Client;
      let originalPid: number;
      try {
        originalPid = (await original.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      } finally {
        await database.client.releaseConnection(original);
      }
      const prior = await fixture.first('rate_limit_counters').first();

      await new Promise(resolve => setTimeout(resolve, RATE_LIMIT_IO_INACTIVITY_MS + 250));

      expect(original.connection.stream.destroyed).to.equal(false);
      expect((await increment(dao, 'idle-reuse')).totalHits).to.equal(2);
      const replacement = await database.client.acquireConnection() as Client;
      try {
        expect(replacement).to.equal(original);
        expect((await replacement.query('SELECT pg_backend_pid() AS pid')).rows[0].pid).to.equal(originalPid);
      } finally {
        await database.client.releaseConnection(replacement);
      }
      const retained = await fixture.first('rate_limit_counters');
      expect(retained).to.have.length(1);
      expect(retained[0].hits).to.equal('2');
      expect(retained[0].reset_at.getTime()).to.equal(prior.reset_at.getTime());
      expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).occupied).to.equal(1);
    } finally {
      await executor.shutdown();
      await transport.shutdown();
      await database.destroy();
    }
  });

  it('retains a healthy idle limiter connection between minute sweeps and then reaps it', async () => {
    const transport = new RateLimitPostgresTransport();
    const database = createRateLimitDatabase({ ...fixture.first.client.config,
      connection: { connectionString: url } }, 'cleanup-idle', transport);
    const pool = database.client.pool;
    const reapAfter = (ms: number) => {
      // Advance only the synchronous idle check. The socket watchdog and
      // the database clock must keep running in real time.
      const simulatedTime = Date.now() + ms;
      const now = sinon.stub(Date, 'now').returns(simulatedTime);
      try { pool.check(); } finally { now.restore(); }
    };

    try {
      const original = await database.raw('SELECT pg_backend_pid() AS pid');
      reapAfter(65_000);
      expect(pool.numFree()).to.equal(1);
      const next = await database.raw('SELECT pg_backend_pid() AS pid');
      expect(next.rows[0].pid).to.equal(original.rows[0].pid);
      reapAfter(76_000);
      expect(pool.numFree()).to.equal(0);
      expect(pool.numUsed()).to.equal(0);
    } finally {
      await transport.shutdown();
      await database.destroy();
    }
  });

  it('preserves both warm leases through idle time before a delayed concurrent caller burst', async () => {
    const transport = new RateLimitPostgresTransport();
    const database = createRateLimitDatabase({ ...fixture.first.client.config,
      connection: { connectionString: url } }, 'acceptance', transport);
    const failures: RateLimitFailureDiagnostic[] = [];
    const executor = new PostgresRateLimitExecutor(64, 1500, value => failures.push(value),
      includeInitialization => transport.settle(includeInitialization));
    const dao = new PostgresRateLimitDao(database, executor, 'acceptance');
    const delayed = await delayOwnedDatabaseReplies(database);

    try {
      const warm = await Promise.all([database.client.acquireConnection(), database.client.acquireConnection()]) as Client[];
      await Promise.all(warm.map(connection => database.client.releaseConnection(connection)));
      await new Promise(resolve => setTimeout(resolve, RATE_LIMIT_IO_INACTIVITY_MS + 250));
      expect(warm.every(connection => !connection.connection.stream.destroyed)).to.equal(true);

      const keys = ['idle-burst-1', 'idle-burst-2', 'idle-burst-3', 'idle-burst-4'];
      expect((await Promise.all(keys.map(key => increment(dao, key)))).map(value => value.totalHits))
        .to.deep.equal([1, 1, 1, 1]);
      expect((await Promise.all(keys.map(key => increment(dao, key)))).map(value => value.totalHits))
        .to.deep.equal([2, 2, 2, 2]);

      expect(failures).to.deep.equal([]);
      expect(database.client.pool.numUsed()).to.equal(0);
      expect(database.client.pool.numPendingAcquires()).to.equal(0);
      const counters = await fixture.first('rate_limit_counters');
      expect(counters).to.have.length(4);
      expect(counters.every(row => row.hits === '2')).to.equal(true);
      expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).occupied).to.equal(4);
    } finally {
      delayed.restore();
      await executor.shutdown();
      await transport.shutdown();
      await database.destroy();
    }
  });

  it('commits a selective-loss quarantine before refusing new or surviving callers', async () => {
    await increment(first, 'lost');
    await increment(first, 'survivor');
    await fixture.first('rate_limit_counters').where({ digest: digest('lost') }).delete();
    expect((await Promise.allSettled([increment(second, 'lost')]))[0]?.status).to.equal('rejected');
    const marker = await fixture.first('rate_limit_partitions')
      .select('*', fixture.first.raw('clock_timestamp() AS observed_at'))
      .where({ budget: 'account' }).first();
    expect(marker.damaged).to.equal(true);
    expect(marker.occupied).to.equal(2);
    expect(marker.recovery_until.getTime() - marker.observed_at.getTime()).to.be.within(59000, 60000);
    expect((await Promise.allSettled([increment(first, 'survivor')]))[0]?.status).to.equal('rejected');
    expect((await fixture.first('rate_limit_counters').first()).hits).to.equal('1');
    // Simulated passage of SQL time: no active window may survive recovery.
    await matureRecovery();
    await first.prepare();
    expect((await increment(second, 'lost')).totalHits).to.equal(1);
    expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).occupied).to.equal(2);
  });

  it('reconciles selective loss on startup without granting permits during its cooldown', async () => {
    await increment(first, 'lost');
    await fixture.first('rate_limit_counters').delete();
    const running = runtime('postgres');
    await running.start();
    expect((await Promise.allSettled([running.probe()]))[0]?.status).to.equal('rejected');
    expect((await Promise.allSettled([running.store('account').increment('new')]))[0]?.status).to.equal('rejected');
    expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).damaged).to.equal(true);
  });

  it('quarantines missing markers and counters rather than interpreting their loss as an empty budget', async () => {
    await fixture.first.raw('TRUNCATE rate_limit_counters, rate_limit_partitions');
    await first.prepare();
    expect(await fixture.first('rate_limit_partitions').where({ damaged: true })).to.have.length(11);
    expect((await Promise.allSettled([increment(first)]))[0]?.status).to.equal('rejected');
    await matureRecovery();
    await first.prepare();
    expect((await increment(second)).totalHits).to.equal(1);
  });

  it('quarantines a changed server epoch while retaining old counters until their recovery window expires', async () => {
    await increment(first);
    // Simulates a persisted marker from the preceding PostgreSQL server epoch.
    await fixture.first('rate_limit_partitions').where({ budget: 'account' })
      .update({ server_started_at: fixture.first.raw("pg_postmaster_start_time() - interval '1 second'") });
    expect((await Promise.allSettled([increment(second)]))[0]?.status).to.equal('rejected');
    const marker = await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first();
    expect(marker.damaged).to.equal(true);
    expect((await fixture.first('rate_limit_counters').first()).hits).to.equal('1');
    await matureRecovery();
    await first.prepare();
    expect((await increment(first)).totalHits).to.equal(1);
  });

  it('anchors clock-regression quarantine after the last observed counter time', async () => {
    await increment(first);
    const future = new Date(Date.now() + 5000);
    await fixture.first('rate_limit_counters').update({ clock_at: future });
    expect((await Promise.allSettled([increment(second)]))[0]?.status).to.equal('rejected');
    const marker = await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first();
    expect(marker.damaged).to.equal(true);
    expect(marker.recovery_until.getTime()).to.be.within(future.getTime() + 60000, future.getTime() + 60001);
    expect((await fixture.first('rate_limit_counters').first()).hits).to.equal('1');
  });

  it('does not repair loss while a previously in-flight active window remains', async () => {
    await increment(first);
    await fixture.first('rate_limit_partitions').where({ budget: 'account' }).update({ damaged: true,
      recovery_until: fixture.first.raw("clock_timestamp() - interval '1 second'") });
    await first.prepare();
    const marker = await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first();
    const retained = await fixture.first('rate_limit_counters').first();
    expect(marker.damaged).to.equal(true);
    expect(marker.recovery_until.getTime()).to.be.within(retained.reset_at.getTime(), retained.reset_at.getTime() + 1);
    expect(retained.hits).to.equal('1');
  });

  it('persists an already detected clock regression even when clock catches up while waiting for the ledger', async () => {
    const running = runtime('postgres');
    await running.start();
    const store = running.store('account');
    await store.increment('clock-wait');
    const blocker = await fixture.first.transaction();
    await blocker('rate_limit_partitions').where({ budget: 'account' }).forUpdate().first();
    // Both the regression and its recovery must use PostgreSQL's clock, including on Docker.
    await fixture.second('rate_limit_counters').update({
      clock_at: fixture.second.raw("clock_timestamp() + interval '300 milliseconds'")
    });
    const attempted = Promise.resolve(store.increment('clock-wait')).then(() => 'permitted', () => 'unavailable');
    try {
      await waitingLimiter(fixture.second, rateLimitApplicationName('acceptance'));
      await fixture.second.raw(`
        select pg_sleep(greatest(0, extract(epoch from (max(clock_at) - clock_timestamp())))::double precision)
        from rate_limit_counters
      `);
    } finally {
      await blocker.rollback();
    }
    expect(await attempted).to.equal('unavailable');
    const marker = await fixture.first('rate_limit_partitions')
      .select('*', fixture.first.raw('clock_timestamp() AS observed_at'))
      .where({ budget: 'account' }).first();
    expect(marker.damaged).to.equal(true);
    expect(marker.recovery_until.getTime() - marker.observed_at.getTime()).to.be.within(59000, 60000);
    expect((await fixture.first('rate_limit_counters').first()).hits).to.equal('1');
  });

  it('keeps existing-counter updates independent of the occupied ledger row lock', async () => {
    const running = runtime('postgres');
    await running.start();
    const store = running.store('account');
    await store.increment('fast-path');
    const blocker = await fixture.first.transaction();
    await blocker('rate_limit_partitions').where({ budget: 'account' }).forUpdate().first();
    try {
      expect((await store.increment('fast-path')).totalHits).to.equal(2);
    } finally {
      await blocker.rollback();
    }
  });

  it('retains counters across an actual owned PostgreSQL restart and waits its natural recovery cooldown', async function () {
    if (process.env.BILLING_RUN_POSTGRES_RESTART_ACCEPTANCE !== 'true') this.skip();
    this.timeout(150000);
    const server = await disposableRestartServer();
    let owned: Awaited<ReturnType<typeof disposableDatabase>> | undefined;
    let reconnected: Knex | undefined;
    const executor = new PostgresRateLimitExecutor();
    try {
      owned = await disposableDatabase('pg', server.url);
      const dao = new PostgresRateLimitDao(owned.first, executor, 'restart');
      await dao.register('c'.repeat(64), 'postgres');
      await dao.prepare();
      // Mature only the initial marker; the server-restart quarantine below uses
      // actual PostgreSQL time with no seeded cooldown or clock acceleration.
      await owned.first('rate_limit_partitions').update({ damaged: false,
        recovery_until: owned.first.raw("clock_timestamp() - interval '1 second'") });
      await dao.increment('account', digest('retained'), 60000);
      await owned.first.destroy();
      await owned.second.destroy();
      await server.restart();
      reconnected = createRateLimitDatabase({ ...owned.first.client.config,
        connection: { connectionString: server.url } }, 'restart');
      const resumed = new PostgresRateLimitDao(reconnected, executor, 'restart');
      await resumed.prepare();
      expect((await Promise.allSettled([resumed.probe('c'.repeat(64))]))[0]?.status).to.equal('rejected');
      expect((await Promise.allSettled([resumed.increment('account', digest('retained'), 60000)]))[0]?.status)
        .to.equal('rejected');
      expect((await reconnected('rate_limit_counters').first()).hits).to.equal('1');
      const marker = await reconnected('rate_limit_partitions').where({ budget: 'account' }).first();
      const remaining = await reconnected.raw('SELECT greatest(0, extract(epoch FROM (?::timestamptz - clock_timestamp())) * 1000) AS milliseconds',
        [marker.recovery_until]);
      await new Promise(resolve => setTimeout(resolve, Number(remaining.rows[0].milliseconds) + 50));
      await resumed.probe('c'.repeat(64));
      expect((await resumed.increment('account', digest('retained'), 60000)).totalHits).to.equal(1);
      expect(await reconnected('rate_limit_counters')).to.have.length(1);
    } finally {
      try {
        await executor.shutdown();
        await reconnected?.destroy();
        await owned?.cleanup();
      } finally {
        await server.cleanup();
      }
    }
  });

  async function matureRecovery() {
    await fixture.first('rate_limit_counters').update({ reset_at: fixture.first.raw("clock_timestamp() - interval '1 second'"),
      clock_at: fixture.first.raw("clock_timestamp() - interval '61 seconds'") });
    await fixture.first('rate_limit_partitions').update({ recovery_until: fixture.first.raw("clock_timestamp() - interval '1 second'") });
  }

  function configuration(storage: 'memory' | 'redis' | 'postgres', changes: Record<string, unknown> = {}) {
    return BillingApiConfigSchema.parse({
      database: { client: 'pg', postgres: { connectionString: url } },
      jobs: { queue: { workerEnabled: true } },
      rateLimits: { storage, postgres: { namespace: 'acceptance' }, ...changes },
      redis: { namespace: 'acceptance', allowUnauthenticatedDevelopment: true,
        url: process.env.INTEGRITY_REDIS_URL ?? 'redis://127.0.0.1:6379' }
    });
  }

  function runtime(storage: 'memory' | 'redis' | 'postgres', changes: Record<string, unknown> = {}, connectionString = url) {
    const config = configuration(storage, changes);
    const databaseOptions: Knex.Config = {
      ...fixture.second.client.config,
      connection: { connectionString }
    };
    const value = new BillingRateLimitRuntime(config, databaseOptions);
    runtimes.push(value);
    return value;
  }

  it('persists a singleton provider/policy fingerprint and rejects Memory, Redis or policy drift', async () => {
    await runtime('postgres').start();
    await runtime('postgres').start();
    for (const candidate of [runtime('memory'), runtime('redis'), runtime('postgres', { account: 301 })]) {
      expect((await Promise.allSettled([candidate.start()]))[0]?.status).to.equal('rejected');
    }
    expect(await fixture.first('runtime_shared_state')).to.have.length(1);
  });

  it('shares exact account counters between differently sized limiter pools', async () => {
    const baseline = runtime('postgres');
    const candidate = runtime('postgres', { postgres: { namespace: 'acceptance', poolMax: 8 } });
    await baseline.start();
    await candidate.start();
    const stores = [baseline.store('account'), candidate.store('account')];
    const values = await Promise.all(Array.from({ length: 40 }, (_, index) =>
      stores[index % stores.length]!.increment('same-synthetic-account')));

    expect(values.map(value => value.totalHits).sort((left, right) => left - right))
      .to.deep.equal(Array.from({ length: 40 }, (_, index) => index + 1));
    expect((await stores[1]!.increment('separate-synthetic-account')).totalHits).to.equal(1);
    expect((await candidate.store('catalog').increment('same-synthetic-account')).totalHits).to.equal(1);
    expect(await fixture.first('runtime_shared_state')).to.have.length(1);
    expect(await fixture.first('rate_limit_counters')).to.have.length(3);
  });

  it('allows eight independent limiter leases while retaining exact atomic increments', async () => {
    const database = createRateLimitDatabase({ ...fixture.first.client.config,
      connection: { connectionString: url } }, 'acceptance', undefined, 8);
    const executor = new PostgresRateLimitExecutor();
    const dao = new PostgresRateLimitDao(database, executor, 'acceptance');
    const leases: unknown[] = [];
    try {
      await acquirePoolLeases<unknown>(8, () => database.client.acquireConnection(), leases);
      expect(database.client.pool.numUsed()).to.equal(8);
      expect(new Set(leases).size).to.equal(8);
      await Promise.all(leases.splice(0).map(lease => database.client.releaseConnection(lease)));
      const values = await Promise.all(Array.from({ length: 48 }, () => increment(dao, 'configured-pool')));
      expect(values.map(value => value.totalHits).sort((left, right) => left - right))
        .to.deep.equal(Array.from({ length: 48 }, (_, index) => index + 1));
      expect(database.client.pool.numUsed()).to.equal(0);
      expect(database.client.pool.numPendingAcquires()).to.equal(0);
      expect(database.client.pool.numFree()).to.be.at.most(8);
    } finally {
      await Promise.all(leases.map(lease => database.client.releaseConnection(lease)));
      await executor.shutdown();
      await database.destroy();
    }
  });

  it('requires an expected fingerprint and expired PG windows before a stopped provider transition', async () => {
    const postgres = runtime('postgres');
    await postgres.start();
    await postgres.store('account').increment('transition');
    const current = await first.configuration();
    const desired = rateLimitConfiguration(configuration('memory'));
    expect((await Promise.allSettled([first.configure('wrong', desired.fingerprint, 'memory')]))[0]?.status)
      .to.equal('rejected');
    expect((await Promise.allSettled([first.configure(current!.fingerprint, desired.fingerprint, 'memory')]))[0]?.status)
      .to.equal('rejected');
    await postgres.shutdown();
    await fixture.first('rate_limit_counters').update({ reset_at: new Date(Date.now() - 1000) });
    await first.configure(current!.fingerprint, desired.fingerprint, 'memory');
    await runtime('memory').start();
    expect((await first.configuration())!.storage).to.equal('memory');
    expect(await fixture.first('rate_limit_counters')).to.have.length(1);
  });

  it('requires cleanup of even expired counters before a stopped namespace change', async () => {
    await first.register('a'.repeat(64), 'postgres');
    await increment(first);
    const changed = new PostgresRateLimitDao(fixture.second, executors[1]!, 'other-acceptance');
    expect((await Promise.allSettled([changed.configure('a'.repeat(64), 'b'.repeat(64), 'postgres')]))[0]?.status)
      .to.equal('rejected');
    await fixture.first('rate_limit_counters').update({ reset_at: new Date(Date.now() - 1000) });
    expect((await Promise.allSettled([changed.configure('a'.repeat(64), 'b'.repeat(64), 'postgres')]))[0]?.status)
      .to.equal('rejected');
    await first.cleanup('account');
    await changed.configure('a'.repeat(64), 'b'.repeat(64), 'postgres');
    expect((await changed.configuration())!.namespace).to.equal('other-acceptance');
    expect(await fixture.first('rate_limit_partitions')).to.have.length(0);
  });

  it('preserves a lost-counter namespace marker until recovery reconciles its occupancy', async () => {
    await first.register('a'.repeat(64), 'postgres');
    await increment(first);
    await fixture.first('rate_limit_counters').delete();
    const changed = new PostgresRateLimitDao(fixture.second, executors[1]!, 'other-acceptance');
    const original = await first.configuration();
    const marker = await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first();

    expect((await Promise.allSettled([changed.configure('a'.repeat(64), 'b'.repeat(64), 'postgres')]))[0]?.status)
      .to.equal('rejected');
    expect(await first.configuration()).to.deep.equal(original);
    expect(await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).to.deep.equal(marker);
    expect(marker.occupied).to.equal(1);

    await first.prepare();
    expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).damaged).to.equal(true);
    expect((await Promise.allSettled([changed.configure('a'.repeat(64), 'b'.repeat(64), 'postgres')]))[0]?.status)
      .to.equal('rejected');
    expect(await first.configuration()).to.deep.equal(original);

    // Simulate the SQL clock after the existing recovery cooldown; the operator
    // cannot bypass reconciliation by changing the namespace while stopped.
    await matureRecovery();
    await first.prepare();
    expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).occupied).to.equal(0);
    await changed.configure('a'.repeat(64), 'b'.repeat(64), 'postgres');
    expect(await first.configuration()).to.deep.equal({
      fingerprint: 'b'.repeat(64), storage: 'postgres', namespace: 'other-acceptance'
    });
    expect(await fixture.first('rate_limit_partitions')).to.have.length(0);
    expect(await fixture.first('rate_limit_counters')).to.have.length(0);
  });

  it('previews the transition command without writes and requires its stopped apply arguments', async () => {
    const postgres = runtime('postgres');
    await postgres.start();
    await postgres.shutdown();
    const before = await first.configuration();
    const desired = rateLimitConfiguration(configuration('memory'));
    const preview = await configureCommand(fixture, [], 'memory');
    expect(preview.stdout).to.contain(desired.fingerprint);
    expect((await first.configuration())!.fingerprint).to.equal(before!.fingerprint);
    expect((await Promise.allSettled([configureCommand(fixture, ['--apply'], 'memory')]))[0]?.status)
      .to.equal('rejected');
    expect((await first.configuration())!.fingerprint).to.equal(before!.fingerprint);
    // No counter was created in this fixture. The timestamp models an operator's
    // prior stopped window while exercising the command's argument/CAS boundary.
    await configureCommand(fixture, ['--apply', '--processing-stopped',
      `--stopped-at=${new Date(Date.now() - 61000).toISOString()}`,
      `--expected-fingerprint=${before!.fingerprint}`], 'memory');
    expect((await first.configuration())!.fingerprint).to.equal(desired.fingerprint);
  });

  it('returns from PostgreSQL to real Redis and back using the existing adapters', async function () {
    if (!process.env.INTEGRITY_REDIS_URL) this.skip();

    const postgres = runtime('postgres');
    const postgresPolicy = rateLimitConfiguration(configuration('postgres'));
    const redisPolicy = rateLimitConfiguration(configuration('redis'));
    await postgres.start();
    await postgres.store('account').increment('transition');
    await postgres.shutdown();
    await fixture.first('rate_limit_counters').update({ reset_at: new Date(Date.now() - 1000) });
    await first.configure(postgresPolicy.fingerprint, redisPolicy.fingerprint, 'redis');
    const redis = runtime('redis');
    await redis.start();
    const redisStore = redis.store('account');
    await redisStore.init?.({ windowMs: 100 } as Options);
    expect((await redisStore.increment('transition')).totalHits).to.equal(1);
    await redis.shutdown();
    await new Promise(resolve => setTimeout(resolve, 150));
    await first.configure(redisPolicy.fingerprint, postgresPolicy.fingerprint, 'postgres');
    const resumed = runtime('postgres');
    await resumed.start();
    expect((await resumed.store('account').increment('transition')).totalHits).to.equal(1);
  });

  it('uses bounded server timeouts and fails closed before financial mutation under a row lock', async () => {
    const running = runtime('postgres');
    await running.start();
    const store = running.store('account');
    await store.increment('locked');
    const blocker = await fixture.first.transaction();
    await blocker('rate_limit_counters').where({ digest: digest('locked') }).forUpdate().first();
    const app = express();
    let mutations = 0;
    app.use(rateLimit({ store, windowMs: 60000, limit: 300, keyGenerator: () => 'locked' }));
    app.post('/', (_req, res) => { mutations++; res.sendStatus(200); });
    app.use(createErrorHandler({ error() {}, warn() {}, info() {}, debug() {} }, false));
    const started = performance.now();
    try {
      const response = await request(app).post('/').expect(503);
      expect(response.body.code).to.equal('billing_rate_limit_unavailable');
      expect(response.headers['retry-after']).to.equal('5');
      expect(performance.now() - started).to.be.lessThan(1500);
      expect(mutations).to.equal(0);
    } finally {
      await blocker.rollback();
    }
    expect((await store.increment('locked')).totalHits).to.equal(2);
  });

  it('captures a real namespace-scoped blocker without retaining SQL or caller keys', async () => {
    const running = runtime('postgres');
    await running.start();
    const store = running.store('account');
    await store.increment('sampler-private-key');
    const blocker = await fixture.first.transaction();
    await blocker('rate_limit_counters').where({ digest: digest('sampler-private-key') }).forUpdate().first();
    const sampler = new LoadLockSampler(createLoadDiagnosticsDatabase(url!), 'acceptance');
    const waiting = Promise.resolve(store.increment('sampler-private-key')).then(() => 'permitted', () => 'unavailable');
    try {
      const pid = await waitingLimiter(fixture.second, rateLimitApplicationName('acceptance'));
      sampler.start();
      expect(await waiting).to.equal('unavailable');
      await sampler.stop();
      const result = sampler.summary();
      expect(result.failedPolls).to.equal(0);
      expect(result.samples.some(row => row.pid === pid && row.wait_event_type === 'Lock'
        && row.blocking_pids.length > 0)).to.equal(true);
      expect(JSON.stringify(result)).not.to.contain('sampler-private-key');
      expect(JSON.stringify(result)).not.to.contain('SELECT');
    } finally {
      await sampler.stop();
      await blocker.rollback();
    }
  });

  it('fails closed on real limiter pool exhaustion and recovers without replaying an increment', async () => {
    const database = createRateLimitDatabase({ ...fixture.second.client.config,
      connection: { connectionString: url } }, 'pool-' + randomUUID());
    const failures: RateLimitFailureDiagnostic[] = [];
    const executor = new PostgresRateLimitExecutor(64, 1500, value => { failures.push(value); });
    const dao = new PostgresRateLimitDao(database, executor, 'acceptance');
    const held: unknown[] = [];
    const release = async () => {
      while (held.length) await database.client.releaseConnection(held.pop());
    };
    try {
      await dao.register('f'.repeat(64), 'postgres');
      await dao.probe('f'.repeat(64));
      held.push(await database.client.acquireConnection());
      held.push(await database.client.acquireConnection());
      expect(database.client.pool.numUsed()).to.equal(2);
      expect(database.client.config.acquireConnectionTimeout).to.equal(1000);
      const app = express();
      let mutations = 0;
      app.use(rateLimit({ store: new PostgresRateLimitStore(dao, 'acceptance', 'account'),
        windowMs: 60000, limit: 300, keyGenerator: () => 'pool-exhaustion' }));
      app.post('/', (_req, res) => { mutations++; res.sendStatus(200); });
      app.use(createErrorHandler({ error() {}, warn() {}, info() {}, debug() {} }, false));
      const started = performance.now();
      const response = await request(app).post('/').expect(503);
      expect(performance.now() - started).to.be.within(950, 1500);
      expect(response.body.code).to.equal('billing_rate_limit_unavailable');
      expect(response.headers['retry-after']).to.equal('5');
      expect(response.text).not.to.contain('Knex');
      expect(response.text).not.to.contain('pool-exhaustion');
      expect(response.text).not.to.contain(url!);
      expect(failures.map(value => value.reason)).to.deep.equal(['acquisition']);
      expect(failures[0]?.elapsedMs).to.be.within(950, 1250);
      expect(mutations).to.equal(0);
      expect(await fixture.first('rate_limit_counters')).to.have.length(0);
      await release();
      await request(app).post('/').expect(200);
      expect(mutations).to.equal(1);
      expect((await fixture.first('rate_limit_counters').first()).hits).to.equal('1');
    } finally {
      await release();
      await executor.shutdown();
      await database.destroy();
    }
  });

  it('uses a slow healthy cold open once and reuses the same limiter connection', async () => {
    const proxy = new RateLimitPostgresProxy(url!);
    await proxy.start();
    proxy.delayNextStartup(650);
    const transport = new RateLimitPostgresTransport();
    const database = createRateLimitDatabase({ ...fixture.first.client.config,
      connection: { connectionString: proxy.url } }, 'slow-cold-open', transport);
    const executor = new PostgresRateLimitExecutor(64, 1500, undefined,
      includeInitialization => transport.settle(includeInitialization));
    let dispatches = 0;
    const dispatched = (query: { sql: string }) => {
      if (query.sql === 'SELECT pg_backend_pid() AS pid') dispatches++;
    };
    database.on('query', dispatched);
    const read = () => executor.run(async signal => {
      signal.throwIfAborted();
      return database.raw<{ rows: Array<{ pid: number }> }>('SELECT pg_backend_pid() AS pid');
    });
    try {
      const first = await read();
      expect(dispatches).to.equal(1);
      expect(proxy.snapshot().clients).to.equal(1);
      const second = await read();
      expect(second.rows[0]?.pid).to.equal(first.rows[0]?.pid);
      expect(dispatches).to.equal(2);
      expect(proxy.snapshot().maximum).to.equal(1);
      expect(database.client.pool.numUsed()).to.equal(0);
    } finally {
      database.removeListener('query', dispatched);
      await executor.shutdown();
      await transport.shutdown();
      await database.destroy();
      await proxy.cleanup();
    }
  });

  it('keeps the original deadline and admission through slow cold open and withheld SQL cleanup', async () => {
    const proxy = new RateLimitPostgresProxy(url!);
    await proxy.start();
    proxy.delayNextStartup(650);
    const transport = new RateLimitPostgresTransport();
    const database = createRateLimitDatabase({ ...fixture.first.client.config,
      connection: { connectionString: proxy.url } }, 'slow-cold-deadline', transport);
    const executor = new PostgresRateLimitExecutor(64, 1500, undefined,
      includeInitialization => transport.settle(includeInitialization));
    let dispatches = 0;
    let workSignal: AbortSignal | undefined;
    let releaseHeld!: () => void;
    const held = new Promise<void>(resolve => { releaseHeld = resolve; });
    let heldResults: Promise<PromiseSettledResult<void>[]> | undefined;
    const withholdWork = (query: { sql: string }) => {
      if (query.sql === 'SELECT pg_sleep(0.9)') { dispatches++; proxy.withhold(); }
    };
    database.on('query', withholdWork);
    try {
      const [result] = await Promise.allSettled([executor.run(signal => {
        workSignal = signal;
        signal.throwIfAborted();
        return database.raw('SELECT pg_sleep(0.9)');
      })]);
      expect(result?.status).to.equal('rejected');
      if (result?.status === 'rejected') expect(result.reason.reason).to.equal('deadline');
      expect(workSignal?.aborted).to.equal(true);
      expect(dispatches).to.equal(1);
      expect(database.client.pool.numUsed()).to.equal(1);
      // Preserve the real 64-slot admission setting. The expired SQL operation
      // still owns one slot; 63 non-I/O holders must leave no extra admission.
      heldResults = Promise.allSettled(Array.from({ length: 63 }, () => executor.run(() => held)));
      const [full] = await Promise.allSettled([executor.run(async () => 1)]);
      expect(full?.status).to.equal('rejected');
      if (full?.status === 'rejected') expect(full.reason.reason).to.equal('admission');
      await proxy.waitForDroppedReply();
      await proxy.waitForIdle();
      await transport.settle(true);
      expect(await executor.run(async () => 1)).to.equal(1);
      releaseHeld();
      expect((await heldResults).every(value => value.status === 'fulfilled')).to.equal(true);
      expect(dispatches).to.equal(1);
      expect(proxy.snapshot().maximum).to.be.at.most(2);
      proxy.forward();
      const recovered = await executor.run(() => database.raw('SELECT 1 AS value'));
      expect(recovered.rows).to.deep.equal([{ value: 1 }]);
      expect(dispatches).to.equal(1);
    } finally {
      releaseHeld();
      await heldResults;
      database.removeListener('query', withholdWork);
      await executor.shutdown();
      await transport.shutdown();
      await database.destroy();
      await proxy.cleanup();
    }
  });

  it('closes a stalled cold open without SQL before the caller deadline', async () => {
    const proxy = new RateLimitPostgresProxy(url!);
    await proxy.start();
    proxy.withhold();
    const transport = new RateLimitPostgresTransport();
    const database = createRateLimitDatabase({ ...fixture.first.client.config,
      connection: { connectionString: proxy.url } }, 'stalled-cold-open', transport);
    const executor = new PostgresRateLimitExecutor(64, 1500, undefined,
      includeInitialization => transport.settle(includeInitialization));
    let dispatches = 0;
    let workSignal: AbortSignal | undefined;
    const dispatched = () => { dispatches++; };
    database.on('query', dispatched);
    try {
      const work = Promise.allSettled([executor.run(signal => {
        workSignal = signal;
        return database.raw('SELECT 1');
      })]);
      await proxy.waitForDroppedReply();
      expect((await work)[0]?.status).to.equal('rejected');
      await proxy.waitForIdle();
      expect(workSignal?.aborted).to.equal(false);
      expect(dispatches).to.equal(0);
      expect(database.client.pool.numUsed()).to.equal(0);
      expect(database.client.pool.numPendingCreates()).to.equal(0);
      expect(database.client.pool.numPendingAcquires()).to.equal(0);
    } finally {
      database.removeListener('query', dispatched);
      await executor.shutdown();
      await transport.shutdown();
      await database.destroy();
      await proxy.cleanup();
    }
  });

  it('retires a warm withheld reply, drains and recovers without replaying an uncertain increment', async () => {
    const proxy = new RateLimitPostgresProxy(url!);
    await proxy.start();
    const running = runtime('postgres', {}, proxy.url);
    try {
      await running.start();
      const store = running.store('account');
      await store.increment('withheld-reply');
      let mutations = 0;
      const application = (selectedStore: Store) => {
        const app = express();
        app.use(rateLimit({ store: selectedStore, windowMs: 60000, limit: 300, keyGenerator: () => 'withheld-reply' }));
        app.post('/', (_req, res) => { mutations++; res.sendStatus(200); });
        app.use(createErrorHandler({ error() {}, warn() {}, info() {}, debug() {} }, false));
        return app;
      };
      proxy.withhold();
      const started = performance.now();
      const response = request(application(store)).post('/').then(value => value);
      await proxy.waitForDroppedReply();

      const stopping = running.shutdown();
      const unavailable = await response;
      await stopping;
      await proxy.waitForIdle();

      expect(unavailable.status).to.equal(503);
      expect(unavailable.body.code).to.equal('billing_rate_limit_unavailable');
      expect(performance.now() - started).to.be.within(1100, 2250);
      expect(mutations).to.equal(0);
      expect((await fixture.first('rate_limit_counters').first()).hits).to.equal('2');
      expect(proxy.snapshot().maximum).to.be.at.most(2);
      proxy.forward();
      const resumed = runtime('postgres', {}, proxy.url);
      await resumed.start();
      await request(application(resumed.store('account'))).post('/').expect(200);
      expect((await fixture.first('rate_limit_counters').first()).hits).to.equal('3');
      expect(mutations).to.equal(1);
    } finally {
      await Promise.all(runtimes.map(value => value.shutdown()));
      await proxy.cleanup();
    }
  });

  it('does not replay a new-caller admission when its committed reply is withheld', async () => {
    const proxy = new RateLimitPostgresProxy(url!);
    await proxy.start();
    const transport = new RateLimitPostgresTransport();
    const database = createRateLimitDatabase({ ...fixture.first.client.config,
      connection: { connectionString: proxy.url } }, 'acceptance', transport);
    const executor = new PostgresRateLimitExecutor(64, 1500, undefined,
      includeInitialization => transport.settle(includeInitialization));
    const dao = new PostgresRateLimitDao(database, executor, 'acceptance');
    const withholdAdmission = (query: { sql: string }) => {
      if (query.sql.startsWith('SELECT * FROM billing_rate_limit_admit_counter(')) proxy.withhold();
    };
    database.on('query', withholdAdmission);

    try {
      const [result] = await Promise.allSettled([increment(dao, 'uncertain-admission')]);

      expect(result?.status).to.equal('rejected');
      await proxy.waitForIdle();
      const counters = await fixture.first('rate_limit_counters');
      expect(counters).to.have.length(1);
      expect(counters[0].hits).to.equal('1');
      expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).occupied).to.equal(1);

      database.removeListener('query', withholdAdmission);
      proxy.forward();
      expect((await increment(dao, 'uncertain-admission')).totalHits).to.equal(2);
      expect(await fixture.first('rate_limit_counters')).to.have.length(1);
    } finally {
      database.removeListener('query', withholdAdmission);
      await executor.shutdown();
      await transport.shutdown();
      await database.destroy();
      await proxy.cleanup();
    }
  });

  it('bounds a cold post-handshake reply blackout and cleans startup before a fresh recovery', async () => {
    const proxy = new RateLimitPostgresProxy(url!);
    await proxy.start();
    proxy.withhold(true);
    const running = runtime('postgres', {}, proxy.url);
    const started = performance.now();
    try {
      const starting = Promise.allSettled([running.start()]);
      await proxy.waitForDroppedReply();

      expect((await starting)[0]?.status).to.equal('rejected');
      await proxy.waitForIdle();

      expect(performance.now() - started).to.be.within(1100, 2250);
      expect(await fixture.first('runtime_shared_state')).to.have.length(0);
      expect(await fixture.first('rate_limit_counters')).to.have.length(0);
      expect(proxy.snapshot().maximum).to.be.at.most(2);
      proxy.forward();
      const resumed = runtime('postgres', {}, proxy.url);
      await resumed.start();
      await resumed.probe();
      expect((await resumed.store('account').increment('cold-recovered')).totalHits).to.equal(1);
    } finally {
      await Promise.all(runtimes.map(value => value.shutdown()));
      await proxy.cleanup();
    }
  });

  it('retires withheld BEGIN and COMMIT replies without rerunning the transaction', async () => {
    const proxy = new RateLimitPostgresProxy(url!);
    await proxy.start();
    const transport = new RateLimitPostgresTransport();
    const database = createRateLimitDatabase({ ...fixture.second.client.config,
      connection: { connectionString: proxy.url } }, 'transaction-wire', transport);
    const executor = new PostgresRateLimitExecutor(64, 1500, undefined,
      includeInitialization => transport.settle(includeInitialization));
    executors.push(executor);
    try {
      for (const phase of ['begin', 'commit']) {
        await executor.run(() => database.raw('SELECT 1 AS value'));
        let entered = 0;
        let completed = 0;
        if (phase === 'begin') proxy.withhold();
        const started = performance.now();
        const pending = Promise.allSettled([executor.run(() => database.transaction(async transaction => {
          entered++;
          await transaction.raw('SELECT 1');
          completed++;
          if (phase === 'commit') proxy.withhold();
          return 1;
        }))]);
        await proxy.waitForDroppedReply();

        expect((await pending)[0]?.status).to.equal('rejected');
        await transport.settle(true);
        await proxy.waitForIdle();

        expect(performance.now() - started).to.be.within(1100, 2250);
        // Knex enters its container once even after failed BEGIN; the completed
        // transaction must reject its first query before any work can complete.
        expect(entered).to.equal(1);
        expect(completed).to.equal(phase === 'begin' ? 0 : 1);
        expect(proxy.snapshot().maximum).to.be.at.most(2);
        proxy.forward();
        const fresh = await executor.run(() => database.raw('SELECT 1 AS value'));
        expect(fresh.rows).to.deep.equal([{ value: 1 }]);
      }
    } finally {
      await executor.shutdown();
      await transport.shutdown();
      await database.destroy();
      await proxy.cleanup();
    }
  });

  it('preserves actual strict TLS trust, hostname verification and owned encrypted retirement', async function () {
    if (process.env.BILLING_RUN_POSTGRES_TLS_ACCEPTANCE !== 'true') this.skip();
    this.timeout(45000);
    const proxy = await RateLimitPostgresTlsProxy.start(url!);
    const owned: Array<{ database: Knex; transport: RateLimitPostgresTransport; executor: PostgresRateLimitExecutor }> = [];
    const create = (ca: Buffer, servername = 'localhost') => {
      const transport = new RateLimitPostgresTransport();
      const database = createRateLimitDatabase({ ...fixture.second.client.config,
        connection: { connectionString: proxy.url, ssl: { ca, servername, rejectUnauthorized: true } } },
      'acceptance', transport);
      const executor = new PostgresRateLimitExecutor(64, 1500, undefined,
        includeInitialization => transport.settle(includeInitialization));
      const value = { database, transport, executor };
      owned.push(value);
      return value;
    };
    try {
      for (const failure of [
        { ca: proxy.wrongCa, servername: 'localhost', codes: ['UNABLE_TO_VERIFY_LEAF_SIGNATURE',
          'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'] },
        { ca: proxy.ca, servername: 'different-owned-host.invalid', codes: ['ERR_TLS_CERT_ALTNAME_INVALID'] }
      ]) {
        const denied = create(failure.ca, failure.servername);
        const started = performance.now();
        const result = await Promise.allSettled([denied.database.raw('SELECT 1')]);
        await denied.transport.settle(true);

        expect(result[0]?.status).to.equal('rejected');
        const error: unknown = result[0]?.status === 'rejected' ? result[0].reason : undefined;
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        expect(failure.codes).to.include(code);
        expect(performance.now() - started).to.be.lessThan(2250);
        await denied.transport.shutdown();
        await denied.database.destroy();
        await proxy.waitForIdle();
      }

      const trusted = create(proxy.ca);
      const dao = new PostgresRateLimitDao(trusted.database, trusted.executor, 'acceptance');
      await dao.register('c'.repeat(64), 'postgres');
      await dao.prepare();
      await dao.probe('c'.repeat(64));
      expect((await increment(dao, 'encrypted-wire')).totalHits).to.equal(1);
      const client = await trusted.database.client.acquireConnection() as Client;
      let backendPid: number;
      try {
        const stream = client.connection.stream as TLSSocket;
        expect(stream.encrypted).to.equal(true);
        expect(stream.authorized).to.equal(true);
        backendPid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      } finally {
        await trusted.database.client.releaseConnection(client);
      }

      await new Promise(resolve => setTimeout(resolve, RATE_LIMIT_IO_INACTIVITY_MS + 250));
      expect(client.connection.stream.destroyed).to.equal(false);
      const reused = await trusted.database.client.acquireConnection() as Client;
      try {
        expect(reused).to.equal(client);
        expect((await reused.query('SELECT pg_backend_pid() AS pid')).rows[0].pid).to.equal(backendPid);
      } finally {
        await trusted.database.client.releaseConnection(reused);
      }

      proxy.withhold();
      const started = performance.now();
      const result = await Promise.allSettled([increment(dao, 'encrypted-wire')]);
      await trusted.executor.shutdown();
      await trusted.transport.shutdown();
      await trusted.database.destroy();
      await proxy.waitForIdle();

      expect(result[0]?.status).to.equal('rejected');
      expect(proxy.droppedReplies()).to.be.greaterThan(0);
      expect(performance.now() - started).to.be.within(1100, 2250);
      expect((await fixture.first('rate_limit_counters').first()).hits).to.equal('2');
    } finally {
      await Promise.all(owned.map(value => value.executor.shutdown()));
      await Promise.all(owned.map(value => value.transport.shutdown()));
      await Promise.all(owned.map(value => value.database.destroy()));
      await proxy.cleanup();
    }
  });

  it('requires the selected PostgreSQL schema for readiness without consuming budgets', async () => {
    const running = runtime('postgres');
    await running.start();
    await running.probe();
    expect(await fixture.first('rate_limit_counters')).to.have.length(0);
    await fixture.first.schema.dropTable('rate_limit_counters');
    // A selected storage must probe its actual counter table, not only SELECT 1.
    expect((await Promise.allSettled([running.probe()]))[0]?.status).to.equal('rejected');
  });

  it('rejects a name-matching routine when the required signature is missing', async () => {
    const schema = (fixture.first.client.config.searchPath as string[])[0]!;
    await fixture.first.raw('DROP FUNCTION ??.billing_rate_limit_admit_counter(text, text, text, integer, integer, timestamptz)', [schema]);
    await fixture.first.raw(`CREATE FUNCTION ??.billing_rate_limit_admit_counter() RETURNS TABLE(hits bigint, remaining_ms numeric)
      LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog
      AS 'BEGIN RETURN QUERY SELECT 1::bigint, 0::numeric; END'`, [schema]);
    const running = runtime('postgres');

    expect((await Promise.allSettled([running.start()]))[0]?.status).to.equal('rejected');
    expect((await Promise.allSettled([first.probe(rateLimitConfiguration(configuration('postgres')).fingerprint)]))[0]?.status)
      .to.equal('rejected');
    expect(await fixture.first('rate_limit_counters')).to.have.length(0);
  });

  it('rejects extra owned-family overloads while typed DAO calls still select exact entrypoints', async () => {
    const schema = (fixture.first.client.config.searchPath as string[])[0]!;
    const running = runtime('postgres');
    await running.start();
    const overloads = [
      ['admit_counter', ''],
      ['admit_counter', 'varchar, varchar, varchar, bigint, bigint, timestamp'],
      ['prepare_partition', 'varchar, varchar, bigint, bigint, timestamp'],
      ['reset_counter', 'varchar, varchar, varchar, bigint'],
      ['cleanup_partition', 'varchar, varchar, bigint, bigint']
    ];
    for (const [name, parameters] of overloads) {
      await fixture.first.raw(`CREATE FUNCTION ??.??(${parameters}) RETURNS boolean
        LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog
        AS 'BEGIN RAISE EXCEPTION USING ERRCODE = ''22023'', MESSAGE = ''Unexpected overload.''; END'`,
      [schema, 'billing_rate_limit_' + name]);
    }
    expect((await Promise.allSettled([running.probe()]))[0]?.status).to.equal('rejected');
    expect((await Promise.allSettled([runtime('postgres').start()]))[0]?.status).to.equal('rejected');
    // Exercise typed DAO calls directly; an incompatible family is not admitted
    // by startup/readiness just because these entrypoints remain unambiguous.
    const store = running.store('account');

    expect((await store.increment('exact-routine')).totalHits).to.equal(1);
    await store.resetKey('exact-routine');
    await store.increment('cleanup-exact-routine');
    await fixture.first('rate_limit_counters').update({ reset_at: new Date(Date.now() - 1000) });
    await running.cleanup();

    expect(await fixture.first('rate_limit_counters')).to.have.length(0);
    expect((await fixture.first('rate_limit_partitions').where({ budget: 'account' }).first()).occupied).to.equal(0);
  });

  it('allows unrelated routine names but rejects an internal nullable-helper overload', async () => {
    const schema = (fixture.first.client.config.searchPath as string[])[0]!;
    const running = runtime('postgres');
    await running.start();
    await fixture.first.raw(`CREATE FUNCTION ??.unrelated_fixture_routine() RETURNS boolean
      LANGUAGE sql AS 'SELECT true'`, [schema]);
    await running.probe();

    await fixture.first.raw(`CREATE FUNCTION ??.billing_rate_limit_lock_partition(text, text, integer, bigint)
      RETURNS ??.rate_limit_partitions LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog
      AS 'BEGIN RAISE EXCEPTION USING ERRCODE = ''22023'', MESSAGE = ''Unexpected nullable helper overload.''; END'`,
    [schema, schema]);

    expect((await Promise.allSettled([running.probe()]))[0]?.status).to.equal('rejected');
    expect((await Promise.allSettled([runtime('postgres').start()]))[0]?.status).to.equal('rejected');
    expect(await fixture.first('rate_limit_counters')).to.have.length(0);
  });

  it('rejects drift in each required routine without consuming caller budgets', async () => {
    const schema = (fixture.first.client.config.searchPath as string[])[0]!;
    const running = runtime('postgres');
    await running.start();
    const routines = await fixture.first.raw(`SELECT routine.oid::regprocedure::text AS signature
      FROM pg_proc AS routine JOIN pg_namespace AS namespace ON namespace.oid = routine.pronamespace
      WHERE namespace.nspname = ? AND routine.proname LIKE 'billing_rate_limit_%'`, [schema]);
    expect(routines.rows).to.have.length(10);

    for (const { signature } of routines.rows as Array<{ signature: string }>) {
      // Signatures are catalog-owned quoted identifiers, not caller input.
      await fixture.first.raw(`ALTER FUNCTION ${signature} STABLE`);
      expect((await Promise.allSettled([running.probe()]))[0]?.status, signature).to.equal('rejected');
      await fixture.first.raw(`ALTER FUNCTION ${signature} VOLATILE`);
      await fixture.first.raw(`ALTER FUNCTION ${signature} STRICT`);
      expect((await Promise.allSettled([running.probe()]))[0]?.status, signature).to.equal('rejected');
      await fixture.first.raw(`ALTER FUNCTION ${signature} CALLED ON NULL INPUT`);
      await fixture.first.raw(`ALTER FUNCTION ${signature} PARALLEL SAFE`);
      expect((await Promise.allSettled([running.probe()]))[0]?.status, signature).to.equal('rejected');
      await fixture.first.raw(`ALTER FUNCTION ${signature} PARALLEL UNSAFE`);
    }

    await fixture.first.raw('ALTER FUNCTION ??.billing_rate_limit_admit_counter(text, text, text, integer, integer, timestamptz) SECURITY DEFINER', [schema]);
    expect((await Promise.allSettled([running.probe()]))[0]?.status).to.equal('rejected');
    await fixture.first.raw('ALTER FUNCTION ??.billing_rate_limit_admit_counter(text, text, text, integer, integer, timestamptz) SECURITY INVOKER', [schema]);
    await fixture.first.raw('ALTER FUNCTION ??.billing_rate_limit_admit_counter(text, text, text, integer, integer, timestamptz) SET statement_timeout = 5000', [schema]);
    expect((await Promise.allSettled([running.probe()]))[0]?.status).to.equal('rejected');
    await fixture.first.raw('ALTER FUNCTION ??.billing_rate_limit_admit_counter(text, text, text, integer, integer, timestamptz) RESET statement_timeout', [schema]);
    await fixture.first.raw('ALTER FUNCTION ??.billing_rate_limit_admit_counter(text, text, text, integer, integer, timestamptz) RESET search_path', [schema]);
    expect((await Promise.allSettled([running.probe()]))[0]?.status).to.equal('rejected');
    await fixture.first.raw('ALTER FUNCTION ??.billing_rate_limit_admit_counter(text, text, text, integer, integer, timestamptz) SET search_path = pg_catalog', [schema]);
    await running.probe();

    expect(await fixture.first('rate_limit_counters')).to.have.length(0);
  });

  for (const protocol of [
    'RETURNS integer',
    'RETURNS TABLE(hits integer, remaining_ms numeric)',
    'RETURNS TABLE(wrong_hits bigint, remaining_ms numeric)'
  ]) {
    it(`rejects an exact admission signature with incompatible ${protocol}`, async () => {
      const schema = (fixture.first.client.config.searchPath as string[])[0]!;
      const running = runtime('postgres');
      await running.start();
      await fixture.first.raw('DROP FUNCTION ??.billing_rate_limit_admit_counter(text, text, text, integer, integer, timestamptz)', [schema]);
      await fixture.first.raw(`CREATE FUNCTION ??.billing_rate_limit_admit_counter(text, text, text, integer, integer, timestamptz)
        ${protocol} LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog
        AS 'BEGIN RAISE EXCEPTION USING ERRCODE = ''22023'', MESSAGE = ''Unexpected protocol.''; END'`, [schema]);

      expect((await Promise.allSettled([running.probe()]))[0]?.status).to.equal('rejected');
      expect((await Promise.allSettled([runtime('postgres').start()]))[0]?.status).to.equal('rejected');
      expect(await fixture.first('rate_limit_counters')).to.have.length(0);
    });
  }

  it('rejects a missing selected counter table before startup can launch workers or listen', async () => {
    await fixture.first.schema.dropTable('rate_limit_counters');
    expect((await Promise.allSettled([runtime('postgres').start()]))[0]?.status).to.equal('rejected');
  });

  it('rejects an incompatible recovery marker shape before startup can launch workers or listen', async () => {
    await fixture.first.schema.alterTable('rate_limit_partitions', table => table.dropColumn('clock_at'));
    expect((await Promise.allSettled([runtime('postgres').start()]))[0]?.status).to.equal('rejected');
  });

  it('enforces actual PostgreSQL SHOW bounds over higher URL and object product settings', async () => {
    for (const source of ['url', 'object']) {
      const connection = new URL(url!);
      if (source === 'url') {
        connection.searchParams.set('statement_timeout', '10000');
        connection.searchParams.set('lock_timeout', '7000');
      } else {
        connection.searchParams.delete('statement_timeout');
        connection.searchParams.delete('lock_timeout');
      }
      const options: Knex.Config = { ...fixture.second.client.config,
        connection: { connectionString: connection.toString(), statement_timeout: 5000, lock_timeout: 4000 },
        pool: { min: 0, max: 1 } };
      const product = knex(options);
      const limiter = createRateLimitDatabase(options, 'server-bounds');
      try {
        const productStatement = await product.raw('SHOW statement_timeout');
        const productLock = await product.raw('SHOW lock_timeout');

        const limiterStatement = await limiter.raw('SHOW statement_timeout');
        const limiterLock = await limiter.raw('SHOW lock_timeout');

        expect(limiterStatement.rows).to.deep.equal([{ statement_timeout: '1s' }]);
        expect(limiterLock.rows).to.deep.equal([{ lock_timeout: '250ms' }]);
        expect(productStatement.rows).to.deep.equal([{ statement_timeout: source === 'url' ? '10s' : '5s' }]);
        expect(productLock.rows).to.deep.equal([{ lock_timeout: source === 'url' ? '7s' : '4s' }]);
      } finally {
        await product.destroy();
        await limiter.destroy();
      }
    }
  });

  it('keeps financial and limiter schema/role authority aligned when inherited through PGOPTIONS', async () => {
    const role = 'limiter_' + randomUUID().replaceAll('-', '');
    const schema = (fixture.first.client.config.searchPath as string[])[0]!;
    const connection = new URL(url!);
    connection.searchParams.delete('options');
    const previous = process.env.PGOPTIONS;
    let product: Knex | undefined;
    let limiter: Knex | undefined;
    await first.register('c'.repeat(64), 'postgres');
    await fixture.first.raw('CREATE ROLE ?? NOLOGIN', [role]);
    try {
      await fixture.first.raw('GRANT USAGE ON SCHEMA ?? TO ??', [schema, role]);
      await fixture.first.raw('GRANT SELECT, INSERT ON TABLE ??.?? TO ??', [schema, 'runtime_shared_state', role]);
      for (const table of ['rate_limit_partitions', 'rate_limit_counters']) {
        await fixture.first.raw('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ??.?? TO ??', [schema, table, role]);
      }
      await fixture.first.raw('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ?? TO ??', [schema, role]);
      process.env.PGOPTIONS = '-c role=' + role + ' -c search_path=' + schema;
      // Neither pool has an explicit Knex searchPath or URL options override.
      const options: Knex.Config = { client: 'pg', connection: { connectionString: connection.toString() },
        pool: { min: 0, max: 1 } };
      product = knex(options);
      limiter = createRateLimitDatabase(options, 'acceptance');
      const executor = new PostgresRateLimitExecutor();
      executors.push(executor);
      const dao = new PostgresRateLimitDao(limiter, executor, 'acceptance');

      const financialAuthority = await product.raw('SELECT current_user AS role, current_schema() AS schema');
      const limiterAuthority = await limiter.raw('SELECT current_user AS role, current_schema() AS schema');

      expect(financialAuthority.rows).to.deep.equal([{ role, schema }]);
      expect(limiterAuthority.rows).to.deep.equal(financialAuthority.rows);
      await dao.probe('c'.repeat(64));
      expect((await increment(dao, 'inherited-authority')).totalHits).to.equal(1);
      expect((await fixture.first('rate_limit_counters').first()).hits).to.equal('1');
    } finally {
      if (previous === undefined) delete process.env.PGOPTIONS;
      else process.env.PGOPTIONS = previous;

      try {
        await product?.destroy();
        await limiter?.destroy();
      } finally {
        await fixture.first.raw('REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA ?? FROM ??', [schema, role]);
        await fixture.first.raw('REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA ?? FROM ??', [schema, role]);
        await fixture.first.raw('REVOKE ALL PRIVILEGES ON SCHEMA ?? FROM ??', [schema, role]);
        await fixture.first.raw('DROP ROLE ??', [role]);
      }
    }
  });

  it('requires every runtime privilege before startup and readiness without consuming a budget', async () => {
    const role = 'limiter_' + randomUUID().replaceAll('-', '');
    const schema = (fixture.first.client.config.searchPath as string[])[0]!;
    const connection = new URL(url!);
    connection.searchParams.set('options', '-c role=' + role);
    await fixture.first.raw('CREATE ROLE ?? NOLOGIN', [role]);
    try {
      await fixture.first.raw('GRANT USAGE ON SCHEMA ?? TO ??', [schema, role]);
      await fixture.first.raw('GRANT SELECT, INSERT ON TABLE ??.?? TO ??', [schema, 'runtime_shared_state', role]);
      for (const table of ['rate_limit_partitions', 'rate_limit_counters']) {
        await fixture.first.raw('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ??.?? TO ??', [schema, table, role]);
      }
      await fixture.first.raw('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ?? TO ??', [schema, role]);
      await fixture.first.raw('REVOKE DELETE ON TABLE ??.?? FROM ??', [schema, 'rate_limit_counters', role]);
      expect((await Promise.allSettled([runtime('postgres', {}, connection.toString()).start()]))[0]?.status)
        .to.equal('rejected');
      await fixture.first.raw('GRANT DELETE ON TABLE ??.?? TO ??', [schema, 'rate_limit_counters', role]);
      const restricted = runtime('postgres', {}, connection.toString());
      await restricted.start();
      await requireIndividualPermissions(restricted, schema, role);
      await fixture.first.raw('REVOKE EXECUTE ON FUNCTION ??.billing_rate_limit_admit_counter(text, text, text, integer, integer, timestamptz) FROM ??', [schema, role]);
      expect((await Promise.allSettled([restricted.probe()]))[0]?.status).to.equal('rejected');
      await fixture.first.raw('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ?? TO ??', [schema, role]);
      await restricted.probe();
      expect(await fixture.first('rate_limit_counters')).to.have.length(0);
      expect(await fixture.first('rate_limit_partitions')).to.have.length(11);
      const store = restricted.store('account');
      await store.increment('permitted');
      await store.decrement('permitted');
      await store.resetKey('permitted');
      expect(await fixture.first('rate_limit_counters')).to.have.length(0);
    } finally {
      await Promise.all(runtimes.map(value => value.shutdown()));
      await fixture.first.raw('REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA ?? FROM ??', [schema, role]);
      await fixture.first.raw('REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA ?? FROM ??', [schema, role]);
      await fixture.first.raw('REVOKE ALL PRIVILEGES ON SCHEMA ?? FROM ??', [schema, role]);
      await fixture.first.raw('DROP ROLE ??', [role]);
    }
  });

  async function requireIndividualPermissions(running: BillingRateLimitRuntime, schema: string, role: string) {
    const required = [
      { table: 'runtime_shared_state', permissions: ['SELECT', 'INSERT'] },
      { table: 'rate_limit_partitions', permissions: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] },
      { table: 'rate_limit_counters', permissions: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] }
    ];
    for (const { table, permissions } of required) {
      for (const permission of permissions) {
        await fixture.first.raw(`REVOKE ${permission} ON TABLE ??.?? FROM ??`, [schema, table, role]);
        expect((await Promise.allSettled([running.probe()]))[0]?.status, `${table} ${permission}`).to.equal('rejected');
        await fixture.first.raw(`GRANT ${permission} ON TABLE ??.?? TO ??`, [schema, table, role]);
      }
    }
    await fixture.first.raw('REVOKE USAGE ON SCHEMA ?? FROM ??', [schema, role]);
    expect((await Promise.allSettled([running.probe()]))[0]?.status).to.equal('rejected');
    await fixture.first.raw('GRANT USAGE ON SCHEMA ?? TO ??', [schema, role]);
    await running.probe();
  }

  it('returns 503 for a real interrupted limiter connection and recovers without replaying a mutation', async () => {
    const capture = captureRateDiagnostics();
    let healthyRetainedState = false;
    let readinessFailures = 0;
    try {
      const running = runtime('postgres');
      await running.start();
      const store = running.store('account');
      await store.increment('disconnect');
      const original = await fixture.first('rate_limit_counters').first('reset_at');
      const blocker = await fixture.first.transaction();
      await blocker('rate_limit_counters').where({ digest: digest('disconnect') }).forUpdate().first();
      const app = express();
      let mutations = 0;
      app.use(rateLimit({ store, windowMs: 60000, limit: 300, keyGenerator: () => 'disconnect' }));
      app.post('/', (_req, res) => { mutations++; res.sendStatus(200); });
      app.use(createErrorHandler({ error() {}, warn() {}, info() {}, debug() {} }, false));
      const response = request(app).post('/').then(value => value);
      try {
        const pid = await waitingLimiter(fixture.second, rateLimitApplicationName('acceptance'));
        await fixture.second.raw('select pg_terminate_backend(?)', [pid]);
        expect((await response).status).to.equal(503);
        expect(mutations).to.equal(0);
      } finally {
        await blocker.rollback();
      }

      await assertHealthyInterruptedState(fixture.first, original.reset_at);
      healthyRetainedState = true;
      // HTTP completion can precede actual cleanup debt. Only read readiness;
      // never retry the interrupted mutation or clear a recovery marker.
      readinessFailures = await waitForSelectedReadiness(running);
      await assertHealthyInterruptedState(fixture.first, original.reset_at);
      expect(capture.records.length).to.be.greaterThan(0);

      await request(app).post('/').expect(200);
      expect(mutations).to.equal(1);
      expect((await fixture.first('rate_limit_counters').first()).hits).to.equal('2');
    } finally {
      capture.restore();
      console.info('BILLING_INTERRUPTED_LIMITER_RECOVERY ' + JSON.stringify({
        diagnostics: capture.records, healthyRetainedState, readinessFailures
      }));
    }
  });
});

function captureRateDiagnostics() {
  const setting = process.env.BILLING_RATE_LIMIT_DIAGNOSTICS;
  const records: RateLimitFailureDiagnostic[] = [];
  const output = sinon.stub(console, 'info').callsFake((message: unknown) => {
    if (typeof message !== 'string' || message.length > 512 || !message.startsWith('BILLING_RATE_LIMIT_DIAGNOSTIC ')) return;
    try {
      const value = JSON.parse(message.slice('BILLING_RATE_LIMIT_DIAGNOSTIC '.length)) as RateLimitFailureDiagnostic;
      if (safeCapturedDiagnostic(value)) records.push({ reason: value.reason, elapsedMs: value.elapsedMs, pending: value.pending });
    } catch {
      // Never retain malformed/raw diagnostic text or affect the observer.
    }
  });
  process.env.BILLING_RATE_LIMIT_DIAGNOSTICS = 'true';
  return { records, restore: () => {
    output.restore();
    if (setting === undefined) delete process.env.BILLING_RATE_LIMIT_DIAGNOSTICS;
    else process.env.BILLING_RATE_LIMIT_DIAGNOSTICS = setting;
  } };
}

function safeCapturedDiagnostic(value: RateLimitFailureDiagnostic): boolean {
  const reasons = ['closed', 'admission', 'deadline', 'acquisition', 'lock-timeout',
    'statement-timeout', 'connection', 'store', 'unknown'];
  return Object.keys(value).length === 3 && reasons.includes(value.reason) && Number.isFinite(value.elapsedMs)
    && value.elapsedMs >= 0 && value.elapsedMs <= 15000 && Number.isInteger(value.pending)
    && value.pending >= 0 && value.pending <= 64;
}

async function assertHealthyInterruptedState(database: Knex, expiry: Date): Promise<void> {
  const partitions = await database.raw<{ rows: Array<{ budget: string; occupied: number; healthy: boolean }> }>(
    `SELECT budget, occupied, NOT damaged AND recovery_until <= clock_timestamp()
       AND clock_at <= clock_timestamp() AND server_started_at = pg_postmaster_start_time()
       AND maximum = 131072 AND window_ms = 60000 AS healthy
     FROM rate_limit_partitions WHERE namespace = ?`, ['acceptance']);
  expect(partitions.rows).to.have.length(11);
  expect(partitions.rows.every(row => row.healthy)).to.equal(true);
  expect(partitions.rows.reduce((total, row) => total + row.occupied, 0)).to.equal(1);
  expect(partitions.rows.find(row => row.budget === 'account')?.occupied).to.equal(1);

  const counters = await database('rate_limit_counters').select('hits', 'reset_at',
    database.raw('clock_at <= clock_timestamp() AS clock_valid'));
  expect(counters).to.have.length(1);
  expect(counters[0].hits).to.equal('1');
  expect(counters[0].clock_valid).to.equal(true);
  expect(counters[0].reset_at.getTime()).to.equal(expiry.getTime());
}

async function waitForSelectedReadiness(running: BillingRateLimitRuntime): Promise<number> {
  const started = performance.now();
  let failures = 0;
  while (performance.now() - started < 2000) {
    try {
      await running.probe();
      expect(performance.now() - started).to.be.lessThan(2000);
      return failures;
    } catch {
      failures++;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Owned limiter did not become ready within the recovery observation budget.');
}

async function delayOwnedDatabaseReplies(database: Knex) {
  const connections = await Promise.all([database.client.acquireConnection(), database.client.acquireConnection()]);
  const owned = new Set(connections);
  await Promise.all(connections.map(connection => database.client.releaseConnection(connection)));

  // Transaction clients inherit this public Knex query boundary too. Only the
  // warmed disposable connections are delayed; SQL/auth bytes are never inspected.
  const clientPrototype = Object.getPrototypeOf(database.client) as Knex.Client;
  const query = clientPrototype.query;
  return sinon.stub(clientPrototype, 'query').callsFake(async function (this: Knex.Client, connection, command) {
    const result = await query.call(this, connection, command);
    if (owned.has(connection)) await new Promise(resolve => setTimeout(resolve, 40));
    return result;
  });
}

async function waitingLimiter(database: Knex, application: string): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const row: { pid: number } | undefined = await database('pg_stat_activity')
      .where({ application_name: application, wait_event_type: 'Lock' }).first('pid');
    if (row) return row.pid;

    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('The owned limiter connection did not reach its lock barrier.');
}

async function configureCommand(
  fixture: Awaited<ReturnType<typeof disposableDatabase>>,
  arguments_: string[],
  storage: string
) {
  const connection = new URL(url!);
  const searchPath = fixture.first.client.config.searchPath as string[];
  connection.searchParams.set('options', '-c search_path=' + searchPath[0]);
  return promisify(execFile)(process.execPath, ['--import', 'tsx', '--conditions=development',
    fileURLToPath(new URL('../../src/scripts/configureRateLimits.ts', import.meta.url)), ...arguments_], {
    timeout: 10000,
    env: {
      ...process.env, NODE_OPTIONS: '', NODE_ENV: 'test', DATABASE_CLIENT: 'pg', DATABASE_URL: connection.toString(),
      BILLING_CONFIG_runtime_topology: 'single', BILLING_CONFIG_runtime_migrations: 'explicit',
      BILLING_CONFIG_rateLimits_storage: storage, BILLING_CONFIG_rateLimits_postgres_namespace: 'acceptance',
      BILLING_CONFIG_redis_namespace: 'acceptance', BILLING_JOB_WORKER_ENABLED: 'true',
      BILLING_CONFIG_redis_url: process.env.INTEGRITY_REDIS_URL ?? 'redis://127.0.0.1:6379'
    }
  });
}
