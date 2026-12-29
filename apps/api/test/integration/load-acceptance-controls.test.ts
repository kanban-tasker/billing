import { expect } from 'chai';
import sinon from 'sinon';
import type { Knex } from 'knex';
import { Client, type ClientConfig } from 'pg';
import { RateLimitPostgresProxy } from './fixtures/rate-limit-postgres-proxy.js';
import { RateLimitPostgresTlsProxy } from './fixtures/rate-limit-postgres-tls.js';
import { campaignQualified, trafficQualified } from './fixtures/load-acceptance-policy.js';
import { LoadLockSampler, createLoadDiagnosticsDatabase } from './fixtures/load-lock-sampler.js';
import { rateLimitApplicationName } from '../../src/db/RateLimitDatabase.js';

describe('Maintained shared-state load controls', () => {
  it('rejects a remote disposable proxy target before listener or certificate work', async () => {
    const remote = 'postgresql://synthetic@remote.invalid:5432/billing_integrity_security';
    const message = 'Owned PostgreSQL proxies require a loopback disposable database.';
    const previous = process.env.BILLING_TEST_OPENSSL_EXECUTABLE;
    // Even a future ordering regression cannot generate certificates or connect
    // remotely: this offline control supplies a deliberately unavailable command.
    process.env.BILLING_TEST_OPENSSL_EXECUTABLE = 'owned-fixture-command-must-not-run';
    try {
      expect(() => new RateLimitPostgresProxy(remote)).to.throw(message);

      const result = await Promise.allSettled([RateLimitPostgresTlsProxy.start(remote)]);

      expect(result[0]?.status).to.equal('rejected');
      const error: unknown = result[0]?.status === 'rejected' ? result[0].reason : undefined;
      expect(error).to.be.instanceOf(Error);
      expect((error as Error).message).to.equal(message);
    } finally {
      if (previous === undefined) delete process.env.BILLING_TEST_OPENSSL_EXECUTABLE;
      else process.env.BILLING_TEST_OPENSSL_EXECUTABLE = previous;
    }
  });

  it('keeps HTTP, availability and percentile qualification strict', () => {
    const valid = { httpRequests: 9000, unexpectedErrors: 0, seconds: 600, requestsPerSecond: 15,
      p95Milliseconds: 1000, p99Milliseconds: 2000 };
    expect(trafficQualified(valid)).to.equal(true);
    for (const change of [{ httpRequests: 8999 }, { unexpectedErrors: 1 },
      { p95Milliseconds: 1001 }, { p99Milliseconds: 2001 }]) {
      expect(trafficQualified({ ...valid, ...change })).to.equal(false);
    }
  });

  it('does not qualify a partial campaign or erase an earlier failed tier', () => {
    const complete = Array.from({ length: 9 }, () => ({ qualified: true }));
    expect(campaignQualified(complete)).to.equal(true);
    expect(campaignQualified(complete.slice(1))).to.equal(false);
    complete[2]!.qualified = false;
    expect(campaignQualified(complete)).to.equal(false);
  });

  it('uses a separate min-zero/max-one diagnostics pool with short server bounds', async () => {
    const database = createLoadDiagnosticsDatabase('postgresql://test:disposable@127.0.0.1:65430/billing_integrity?options=-c%20search_path%3Downed');
    try {
      expect(database.client.config.pool).to.include({ min: 0, max: 1 });
      expect(database.client.config.acquireConnectionTimeout).to.equal(250);
      const connection = database.client.config.connection as { options: string; application_name: string };
      expect(connection.options).to.equal('-c search_path=owned -c statement_timeout=250 -c lock_timeout=100');
      expect(connection.application_name).to.equal('billing-load-lock-sampler');
    } finally {
      await database.destroy();
    }
  });

  it('preserves inherited diagnostic role/search_path and empty URL fallback', async () => {
    const previous = process.env.PGOPTIONS;
    process.env.PGOPTIONS = '-c role=diagnostic_role -c search_path=diagnostic_schema';
    const database = createLoadDiagnosticsDatabase('postgresql://synthetic@127.0.0.1:9/synthetic?options=');
    try {
      const connection = database.client.config.connection as { options: string };

      expect(connection.options).to.equal(process.env.PGOPTIONS + ' -c statement_timeout=250 -c lock_timeout=100');
    } finally {
      if (previous === undefined) delete process.env.PGOPTIONS;
      else process.env.PGOPTIONS = previous;

      await database.destroy();
    }
  });

  it('enforces diagnostic native startup bounds over higher URL settings', async () => {
    const database = createLoadDiagnosticsDatabase('postgresql://synthetic@127.0.0.1:9/synthetic?statement_timeout=10000&lock_timeout=7000');
    try {
      const connection = database.client.config.connection as ClientConfig;
      const client = new Client(connection) as unknown as {
        getStartupConf(): { statement_timeout?: string; lock_timeout?: string }
      };

      expect(client.getStartupConf()).to.include({ statement_timeout: '250', lock_timeout: '100' });
    } finally {
      await database.destroy();
    }
  });

  it('retains bounded sanitized blocker evidence from only the owned application names', async () => {
    const clock = sinon.useFakeTimers();
    const raw = sinon.stub().resolves({ rows: Array.from({ length: 64 }, (_, index) => ({
      pid: index + 1, wait_event_type: 'IO', wait_event: 'DataFileRead', blocking_pids: [], query: 'private SQL'
    })) });
    const destroy = sinon.stub().resolves();
    const sampler = new LoadLockSampler({ raw, destroy } as unknown as Knex, 'owned');
    try {
      sampler.start();
      await clock.tickAsync(1);
      raw.resolves({ rows: [{ pid: 90, wait_event_type: 'Lock', wait_event: 'tuple', blocking_pids: [91] }] });
      await clock.tickAsync(200);
      const result = sampler.summary();
      expect(result.samples).to.have.length(64);
      expect(result.droppedSamples).to.equal(1);
      expect(result.samples.some(row => row.pid === 90)).to.equal(true);
      expect(JSON.stringify(result)).not.to.contain('private SQL');
      expect(raw.firstCall.args[1]).to.deep.equal(['owned', rateLimitApplicationName('owned')]);
      await sampler.stop();
      const calls = raw.callCount;
      await clock.tickAsync(1000);
      expect(raw.callCount).to.equal(calls);
      expect(destroy.calledOnce).to.equal(true);
    } finally {
      clock.restore();
    }
  });

  it('does not overlap polls or destroy its connection before an in-flight poll settles', async () => {
    const clock = sinon.useFakeTimers();
    let settle!: (value: { rows: unknown[] }) => void;
    const raw = sinon.stub().returns(new Promise(resolve => { settle = resolve; }));
    const destroy = sinon.stub().resolves();
    const sampler = new LoadLockSampler({ raw, destroy } as unknown as Knex, 'owned');
    try {
      sampler.start();
      await clock.tickAsync(1000);
      expect(raw.calledOnce).to.equal(true);
      const stopped = sampler.stop();
      expect(destroy.notCalled).to.equal(true);
      settle({ rows: [] });
      await stopped;
      expect(destroy.calledOnce).to.equal(true);
    } finally {
      clock.restore();
    }
  });

  it('counts diagnostic failures without retaining driver messages or scheduling overlapping retries', async () => {
    const clock = sinon.useFakeTimers();
    const raw = sinon.stub().rejects(new Error('private connection string'));
    const sampler = new LoadLockSampler({ raw, destroy: sinon.stub().resolves() } as unknown as Knex, 'owned');
    try {
      sampler.start();
      await clock.tickAsync(1);
      expect(sampler.summary().failedPolls).to.equal(1);
      expect(JSON.stringify(sampler.summary())).not.to.contain('private');
      await sampler.stop();
    } finally {
      clock.restore();
    }
  });
});
