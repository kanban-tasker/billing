import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import express from 'express';
import rateLimit from 'express-rate-limit';
import request from 'supertest';
import { RedisConfigSchema } from '../../src/config/RedisConfig.js';
import { RedisRateLimitConnection } from '../../src/http/limiting/RedisRateLimitConnection.js';
import { RedisRateLimitStore } from '../../src/http/limiting/RedisRateLimitStore.js';
import { createErrorHandler } from '../../src/http/errors.js';

const url = process.env.INTEGRITY_REDIS_URL;
const suite = url ? describe : describe.skip;

suite('RedisRateLimitStore real Redis', function () {
  this.timeout(15000);
  let first: RedisRateLimitConnection;
  let second: RedisRateLimitConnection;
  let namespace: string;

  beforeEach(async () => {
    if (!url) throw new Error('Dedicated Redis URL required.');
    namespace = `acceptance:${randomUUID()}`;
    const options = RedisConfigSchema.parse({
      url,
      mode: process.env.INTEGRITY_REDIS_MODE ?? 'standalone',
      authentication: process.env.INTEGRITY_REDIS_AUTH ?? 'local',
      allowUnauthenticatedDevelopment: true,
      maxReconnectAttempts: 0,
      connectTimeoutMs: 500
    });
    first = new RedisRateLimitConnection(options);
    second = new RedisRateLimitConnection(options);
    await Promise.all([first.connect(), second.connect()]);
  });

  afterEach(() => {
    first?.destroy();
    second?.destroy();
  });

  function store(connection: RedisRateLimitConnection, budget = 'account') {
    return new RedisRateLimitStore(connection, namespace, budget);
  }

  it('counts every concurrent request once across independent connections', async () => {
    const a = store(first);
    const b = store(second);
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, index) => (index % 2 === 0 ? a : b).increment('account-A'))
    );
    expect(results.map((result) => result.totalHits).sort((a, b) => a - b)).to.deep.equal(
      Array.from({ length: 100 }, (_, index) => index + 1)
    );
    expect((await a.increment('account-B')).totalHits).to.equal(1);
    expect((await store(second, 'catalog').increment('account-A')).totalHits).to.equal(1);
  });

  it('retains budgets after a process connection restarts', async () => {
    await store(first).increment('restart');
    first.destroy();
    expect((await store(second).increment('restart')).totalHits).to.equal(2);
  });

  it('retains decrement/reset semantics while PostgreSQL remains an optional alternative', async () => {
    const counter = store(first);
    await counter.increment('a');
    await counter.decrement('a');
    await counter.decrement('a');
    expect((await store(second).increment('a')).totalHits).to.equal(1);
    await counter.resetKey('a');
    expect((await store(second).increment('a')).totalHits).to.equal(1);
    await counter.decrement('missing');
    expect((await counter.increment('missing')).totalHits).to.equal(1);
  });

  it('establishes expiry atomically and starts a new window after expiry', async () => {
    const counter = store(first);
    const app = express();
    app.use(rateLimit({ store: counter, windowMs: 100, limit: 1 }));
    app.get('/', (_req, res) => res.sendStatus(200));
    await request(app).get('/').expect(200);
    await request(app).get('/').expect(429);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await request(app).get('/').expect(200);
  });

  it('returns a bounded retryable 503 without executing a mutation when Redis is unavailable', async () => {
    const app = express();
    let mutations = 0;
    app.use(rateLimit({ store: store(first), windowMs: 60000, limit: 2 }));
    app.post('/', (_req, res) => {
      mutations += 1;
      res.sendStatus(200);
    });
    app.use(createErrorHandler({ error() {}, warn() {}, info() {}, debug() {} }, false));
    first.destroy();
    const response = await request(app).post('/').expect(503);
    expect(response.body.code).to.equal('billing_rate_limit_unavailable');
    expect(response.headers['retry-after']).to.equal('5');
    expect(mutations).to.equal(0);
  });

  it('shares the HTTP budget and retry timing across two application instances', async () => {
    const apps = [first, second].map((connection) => {
      const app = express();
      app.use(rateLimit({ store: store(connection), windowMs: 60000, limit: 2, standardHeaders: true }));
      app.get('/', (_req, res) => res.sendStatus(200));
      return app;
    });
    await request(apps[0]!).get('/').expect(200);
    await request(apps[1]!).get('/').expect(200);
    const response = await request(apps[0]!).get('/').expect(429);
    expect(Number(response.headers['retry-after'])).to.be.within(1, 60);
  });

  it('rejects password authentication against the unauthenticated test server', async function () {
    if (process.env.INTEGRITY_REDIS_AUTH) this.skip();
    const bad = new RedisRateLimitConnection(
      RedisConfigSchema.parse({
        url,
        authentication: 'password',
        username: 'nonexistent-acceptance-user',
        password: 'deliberately-invalid',
        connectTimeoutMs: 200,
        maxReconnectAttempts: 0
      })
    );
    try {
      expect((await Promise.allSettled([bad.connect()]))[0]?.status).to.equal('rejected');
    } finally {
      bad.destroy();
    }
  });
});
