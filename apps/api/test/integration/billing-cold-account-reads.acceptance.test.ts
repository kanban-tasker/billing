import { fork, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from 'chai';
import type { Knex } from 'knex';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { createLoadDiagnosticsDatabase, LoadLockSampler } from './fixtures/load-lock-sampler.js';
import { ColdReadEvidence, coldPhaseComplete, coldReadOptions, coldReadRequestId, remainingReadinessBudget } from './fixtures/cold-read-evidence.js';

const enabled = process.env.BILLING_RUN_COLD_READ_ACCEPTANCE === 'true';
const product = 'cold_read_acceptance';
const scopes = ['billing.status.read', 'billing.entitlements.read', 'billing.usage.read'];
const paths = ['/internal/billing-status/', '/internal/entitlements/', '/internal/usage/summary/'];
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

(enabled ? describe : describe.skip)('Cold-account read real-process diagnostic', function () {
  this.timeout(180000);
  let fixture: Awaited<ReturnType<typeof disposableDatabase>>;
  let child: ChildProcess | undefined;
  let sampler: LoadLockSampler | undefined;
  let database: Knex;
  let base: string;
  let token: string;
  let namespace: string;
  let evidence: ColdReadEvidence;
  let effectiveConfiguration: unknown;
  const options = coldReadOptions(process.env);
  const adminToken = randomUUID();
  const pending = new Set<Promise<void>>();

  before(async () => {
    const url = process.env.INTEGRITY_DATABASE_URL;
    if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname)) {
      throw new Error('An explicitly disposable loopback integrity database is required.');
    }
    fixture = await disposableDatabase('pg', url);
    database = fixture.first;
    namespace = 'cold_' + randomUUID().replaceAll('-', '');
    evidence = new ColdReadEvidence(options.accounts);
    const connection = new URL(url);
    connection.searchParams.set('options', '-c search_path=' + String(database.client.config.searchPath![0]));
    connection.searchParams.set('application_name', namespace);
    await start(connection.toString());
    await admin('/admin/products', { productCode: product, name: 'Owned cold read fixture', defaultProvider: 'stripe' });
    const client = await admin('/admin/service-clients', { clientId: product, productCode: product, allowedScopes: scopes });
    const response = await fetch(base + '/oauth/token', {
      method: 'POST', signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: product,
        client_secret: String(client.clientSecret), scope: scopes.join(' ') })
    });
    if (response.status !== 200) throw new Error('Owned token preparation failed.');
    token = String((await response.json() as { access_token: string }).access_token);
    const accounts = Array.from({ length: options.accounts }, (_, index) => ({
      product_code: product, external_account_id: 'fixture-' + index, external_account_type: 'user'
    }));
    for (let index = 0; index < accounts.length; index += 500) await database('billing_accounts').insert(accounts.slice(index, index + 500));
    // Warm token verification, shared source/service counters and both connection pools,
    // without admitting any member of the measured account cohort.
    await Promise.all(Array.from({ length: 10 }, () => read('/internal/billing-status/warmup-only')));
    await seedRetainedCounters();
    sampler = new LoadLockSampler(createLoadDiagnosticsDatabase(connection.toString()), namespace);
    sampler.start();
  });

  after(async () => {
    await Promise.allSettled([...pending]);
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = new Promise<void>(resolve => child!.once('exit', () => resolve()));
      const timer = setTimeout(() => child!.kill('SIGKILL'), 32000);
      child.kill('SIGTERM');
      await stopped;
      clearTimeout(timer);
    }
    await sampler?.stop();
    await fixture?.cleanup();
  });

  async function start(connection: string): Promise<void> {
    const listener = createServer();
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('Owned loopback listener failed.');
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE)$/i.test(key)));
    child = fork(new URL('./fixtures/cold-read-process.js', import.meta.url), [], {
      execArgv: [], stdio: ['ignore', 'pipe', 'ignore', 'ipc'], env: {
        ...inherited, NODE_OPTIONS: '', NODE_ENV: 'test', PORT: String(address.port),
        DATABASE_CLIENT: 'pg', DATABASE_URL: connection, BILLING_PUBLIC_URL: 'http://127.0.0.1:' + address.port,
        BILLING_CONFIG_http_host: '127.0.0.1',
        BILLING_CONFIG_runtime_migrations: 'explicit', BILLING_CONFIG_runtime_topology: 'multi',
        BILLING_CONFIG_rateLimits_storage: 'postgres', BILLING_CONFIG_rateLimits_postgres_namespace: namespace,
        BILLING_CONFIG_rateLimits_postgres_poolMax: '16', BILLING_RATE_LIMIT_SERVICE: '30000', BILLING_RATE_LIMIT_IP: '60000',
        BILLING_CONFIG_database_pool_min: '2', BILLING_CONFIG_database_pool_max: '10',
        BILLING_CONFIG_telemetry_enabled: 'false', BILLING_STAGE_TIMING_DIAGNOSTICS: 'true', BILLING_RATE_LIMIT_DIAGNOSTICS: 'true',
        ADMIN_AUTH_MODE: 'local-dev', ADMIN_DEV_TOKEN: adminToken, BILLING_LOCAL_TOKEN_SECRET: 'owned-' + namespace,
        STRIPE_ENABLED: 'false', PAYPAL_ENABLED: 'false', APPLE_IAP_ENABLED: 'false', GOOGLE_PLAY_ENABLED: 'false',
        BILLING_JOB_QUEUE_PROVIDER: 'database', BILLING_JOB_WORKER_ENABLED: 'true'
      }
    });
    child.on('message', (message: unknown) => {
      if (message && typeof message === 'object' && 'kind' in message && message.kind === 'cold-read-configuration'
        && 'values' in message) effectiveConfiguration = message.values;
    });
    child.stdout!.on('data', (chunk: Buffer) => evidence.observeChunk(chunk.toString()));
    base = 'http://127.0.0.1:' + address.port;
    const readyDeadline = performance.now() + 150000;
    for (;;) {
      const remaining = remainingReadinessBudget(readyDeadline, performance.now(), 1000);
      if (!remaining) break;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('Owned Billing process exited before ready.');
      const ready = await fetch(base + '/ready', { signal: AbortSignal.timeout(remaining) }).then(result => result.ok).catch(() => false);
      if (ready && remainingReadinessBudget(readyDeadline, performance.now(), 1000) > 0) {
        expect(effectiveConfiguration).to.deep.equal({ host: '127.0.0.1', service: 30000, sourceIp: 60000, account: 300,
          financialPool: 10, financialAcquireMs: 5000, limiterPool: 16, worker: true,
          storage: 'postgres', topology: 'multi', migrations: 'explicit' });
        return;
      }
      const pause = remainingReadinessBudget(readyDeadline, performance.now(), 100);
      if (pause) await delay(pause);
    }
    throw new Error('Owned Billing readiness deadline exceeded.');
  }

  async function admin(path: string, body: unknown): Promise<Record<string, unknown>> {
    const response = await fetch(base + path, { method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json', 'x-billing-admin': adminToken }, body: JSON.stringify(body) });
    if (response.status !== 201) throw new Error('Owned administration fixture preparation failed.');
    return response.json() as Promise<Record<string, unknown>>;
  }

  async function read(path: string, requestId?: string): Promise<{ status: number; code: string }> {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + token, ...(requestId ? { 'x-request-id': requestId } : {}) } });
    const body: unknown = await response.json();
    const candidate = body && typeof body === 'object' && 'code' in body ? body.code : undefined;
    const code = candidate === 'billing_rate_limit_unavailable' || candidate === 'billing_rate_limited' ? candidate : 'unclassified';
    return { status: response.status, code };
  }

  async function seedRetainedCounters(): Promise<void> {
    if (!options.retained) return;
    // Fixture-only consistent state, not a shortcut through production admission.
    // Financial accounts remain independent of these synthetic limiter keys.
    await database.transaction(async transaction => {
      await transaction('rate_limit_partitions').where({ namespace, budget: 'account' }).forUpdate().first();
      await transaction.raw(`INSERT INTO rate_limit_counters(namespace,budget,digest,hits,reset_at,clock_at)
        SELECT ?, 'account', md5('retained-' || value) || md5('counter-' || value), 1,
          clock_timestamp() + interval '60 seconds', clock_timestamp() FROM generate_series(1, ?) AS value`,
      [namespace, options.retained]);
      await transaction('rate_limit_partitions').where({ namespace, budget: 'account' }).increment('occupied', options.retained);
    });
  }

  async function counterCount(): Promise<number> {
    const row = await database('rate_limit_counters').where({ namespace, budget: 'account' }).count('* as count').first();
    return Number(row!.count);
  }

  async function runPhase(phase: 'cold' | 'warm') {
    const startedAt = new Date().toISOString();
    const started = performance.now();
    const latencies: number[] = [];
    const statuses: Record<string, number> = {};
    const failureCodes: Record<string, number> = {};
    let skipped = 0;
    let transportFailures = 0;
    let maximumPending = 0;
    let maximumDispatchLagMs = 0;
    for (let index = 0; index < options.accounts; index++) {
      const due = started + index * 1000 / options.rate;
      await delay(Math.max(0, due - performance.now()));
      maximumDispatchLagMs = Math.max(maximumDispatchLagMs, performance.now() - due);
      if (pending.size >= 64) { skipped++; continue; }
      const before = performance.now();
      const request = read(paths[index % paths.length]! + 'fixture-' + index, coldReadRequestId(phase, index))
        .then(({ status, code }) => {
          statuses[status] = (statuses[status] ?? 0) + 1;
          if (status >= 400) failureCodes[code] = (failureCodes[code] ?? 0) + 1;
        })
        .catch(() => { transportFailures++; })
        .finally(() => { latencies.push(performance.now() - before); pending.delete(request); });
      pending.add(request);
      maximumPending = Math.max(maximumPending, pending.size);
    }
    await Promise.all([...pending]);
    await delay(Math.max(0, started + options.accounts * 1000 / options.rate - performance.now()));
    latencies.sort((left, right) => left - right);
    const percentile = (fraction: number) => latencies[Math.max(0, Math.ceil(latencies.length * fraction) - 1)] ?? null;
    return { phase, startedAt, finishedAt: new Date().toISOString(), requests: latencies.length, statuses, failureCodes, skipped, transportFailures, maximumPending,
      maximumDispatchLagMs, elapsedMs: performance.now() - started, p95Ms: percentile(.95), p99Ms: percentile(.99) };
  }

  async function explainCount() {
    const result = await database.raw(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT count(*)::integer, coalesce(max(clock_at), 'epoch'::timestamptz), coalesce(max(reset_at), 'epoch'::timestamptz)
      FROM (SELECT clock_at,reset_at FROM rate_limit_counters WHERE namespace=? AND budget=? LIMIT 131073) AS bounded`,
    [namespace, 'account']);
    const plan = result.rows[0]['QUERY PLAN'][0];
    type Plan = { 'Node Type': string; 'Actual Rows': number; 'Actual Loops': number; Plans?: Plan[] };
    const nodes: Array<{ node: string; rows: number; loops: number }> = [];
    const visit = (node: Plan): void => {
      const allowed = new Set(['Aggregate', 'Limit', 'Seq Scan', 'Index Scan', 'Index Only Scan', 'Bitmap Heap Scan', 'Bitmap Index Scan']);
      nodes.push({ node: allowed.has(node['Node Type']) ? node['Node Type'] : 'other', rows: node['Actual Rows'], loops: node['Actual Loops'] });
      for (const child of node.Plans ?? []) visit(child);
    };
    visit(plan.Plan);
    return { executionMs: Number(plan['Execution Time']), nodes: nodes.slice(0, 16) };
  }

  it('compares the same offered read mix with absent and existing account counters', async () => {
    const before = await counterCount();
    const countPlan = await explainCount();
    const started = performance.now();
    const cold = await runPhase('cold');
    const afterCold = await counterCount();
    const coldComplete = coldPhaseComplete(options.accounts, before, afterCold, cold);
    const warm = coldComplete ? await runPhase('warm') : undefined;
    const pairedMs = performance.now() - started;
    // Confirm the final request summaries have reached the bounded stdout parser.
    const completedPhase = warm ? 'warm' : 'cold';
    const completedRequests = warm?.requests ?? cold.requests;
    for (let attempt = 0; attempt < 50 && evidence.summary().requests[completedPhase] < completedRequests; attempt++) await delay(20);
    const diagnostics = evidence.summary();
    const lockSummary = sampler!.summary();
    const waits: Record<string, number> = {};
    for (const sample of lockSummary.samples) {
      const family = ['Lock', 'IO', 'Client', 'IPC', 'LWLock', 'Timeout', 'Activity'].includes(sample.wait_event_type) ? sample.wait_event_type : 'other';
      waits[family] = (waits[family] ?? 0) + 1;
    }
    const measuredDigests = Array.from({ length: options.accounts }, (_, index) => digest(JSON.stringify([product, 'fixture-' + index])));
    const retainedMeasured = await database('rate_limit_counters').where({ namespace, budget: 'account' }).whereIn('digest', measuredDigests).count('* as count').first();
    console.info('BILLING_COLD_READ_EVIDENCE ' + JSON.stringify({ options, before, afterCold, countPlan, cold, warm: warm ?? null,
      warmComparisonEligible: coldComplete, warmNotRunReason: warm ? null : 'cold-incomplete',
      pairedMs, retainedMeasured: Number(retainedMeasured!.count), diagnostics, effectiveConfiguration,
      locks: { polls: lockSummary.polls, failedPolls: lockSummary.failedPolls, droppedSamples: lockSummary.droppedSamples, sampledWaitClasses: waits },
      causationEstablished: false }));
    expect(before).to.equal(options.retained + 1);
    expect(coldComplete, 'Cold phase was incomplete; no warm comparison was dispatched.').to.equal(true);
    expect(afterCold - before).to.equal(options.accounts);
    expect(pairedMs, 'Pair exceeded the unchanged 60-second window; warm comparison is invalid.').to.be.lessThan(55000);
    for (const phase of warm ? [cold, warm] : [cold]) {
      expect(phase.skipped).to.equal(0);
      expect(phase.transportFailures).to.equal(0);
      expect(phase.statuses).to.deep.equal({ 200: options.accounts });
    }
    expect(diagnostics.requests).to.deep.equal({ cold: options.accounts, warm: options.accounts });
    expect(diagnostics.invalid + diagnostics.oversizedLines).to.equal(0);
    for (const phase of ['cold', 'warm'] as const) assertCoverage(diagnostics, phase);
    expect(Number(retainedMeasured!.count)).to.equal(options.accounts);
    expect(lockSummary.failedPolls).to.equal(0);
  });

  function assertCoverage(diagnostics: ReturnType<ColdReadEvidence['summary']>, phase: 'cold' | 'warm'): void {
    const summaries = Math.floor(options.accounts / 3);
    expect(diagnostics.coverageByOperation[phase]).to.deep.equal({
      'status/observed': Math.ceil(options.accounts / 3),
      'entitlements/observed': Math.floor((options.accounts + 1) / 3),
      'usage-summary/dropped': summaries
    });
    // Knex transaction boundary queries have no __knexQueryUid. The existing
    // observer correctly leaves BEGIN/COMMIT unmeasured; never call this complete.
    expect(diagnostics.unmeasured[phase]).to.deep.equal({ 'usage-summary/query-execution/financial/unobserved': 2 * summaries });
    expect(diagnostics.incomplete[phase]).to.equal(3 * summaries);
    expect(diagnostics.maximumDropped[phase]).to.equal(2);
    expect(diagnostics.maximumPending[phase] + diagnostics.missingSnapshots[phase] + diagnostics.late[phase]).to.equal(0);
    expect(diagnostics.timingComplete).to.equal(false);
  }
});
