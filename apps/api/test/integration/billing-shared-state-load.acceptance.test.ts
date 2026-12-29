import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import { UsageDao } from '../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { LoadLockSampler, createLoadDiagnosticsDatabase } from './fixtures/load-lock-sampler.js';
import { campaignQualified, trafficQualified } from './fixtures/load-acceptance-policy.js';

type Account = { external: string; id: number; spent: number };
type Result = { status: number; value: Record<string, unknown> };
type Stage = { replicas: number; requestsPerSecond: number; seconds: number; name: string };
type Reservation = { billing_account_id: number; reservation_id: string; status: string;
  reserved_quantity: number; committed_quantity: number };
type Event = { billing_account_id: number; reservation_id: string; quantity: number };

const url = process.env.INTEGRITY_DATABASE_URL;
const enabled = process.env.BILLING_RUN_LOAD_ACCEPTANCE === 'true';
const provider = process.env.INTEGRITY_RATE_LIMIT_STORAGE ?? 'postgres';
const profile = process.env.BILLING_LOAD_PROFILE ?? 'full';
const diagnosticReasons = new Set([
  'closed', 'admission', 'deadline', 'acquisition', 'lock-timeout',
  'statement-timeout', 'connection', 'store', 'unknown'
]);

(enabled ? describe : describe.skip)('Shared-state sustained real-process acceptance', function () {
  this.timeout(160 * 60_000);

  let admin: Knex;
  let database: Knex;
  let schema: string;
  let clientSecret: string;
  let token = '';
  let tokenExpires = 0;
  let requestIndex = 0;
  let committed = 0;
  const children: ChildProcess[] = [];
  const bases: string[] = [];
  const accounts: Account[] = [];
  const pending = new Set<Promise<void>>();
  const stages: Array<{ qualified: boolean } & Record<string, unknown>> = [];
  let lockSampler: LoadLockSampler | undefined;
  let diagnosticCounts: Record<string, number> = {};
  const adminToken = randomUUID();

  async function port(): Promise<number> {
    const server = createServer();

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();

    if (!address || typeof address === 'string')
      throw new Error('Owned loopback listener did not allocate a port.');

    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));

    return address.port;
  }

  async function call(base: string, path: string, body: unknown, adminRequest = false): Promise<Result> {
    const response = await fetch(base + path, {
      method: 'POST',
      signal: AbortSignal.timeout(5_000),
      headers: {
        'content-type': 'application/json',
        ...(adminRequest ? { 'x-billing-admin': adminToken } : { authorization: 'Bearer ' + token })
      },
      body: JSON.stringify(body)
    });

    const value: unknown = await response.json();

    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Unexpected response shape; sensitive response omitted.');

    return { status: response.status, value: value as Record<string, unknown> };
  }

  async function refreshToken(): Promise<void> {
    if (Date.now() < tokenExpires)
      return;

    const response = await fetch(bases[0] + '/oauth/token', {
      method: 'POST',
      signal: AbortSignal.timeout(5_000),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials', client_id: 'load_acceptance',
        client_secret: clientSecret, scope: 'billing.usage.read billing.usage.write'
      })
    });

    expect(response.status).to.equal(200);
    const value = await response.json() as { access_token: string; expires_in?: number };

    token = value.access_token;
    tokenExpires = Date.now() + Math.max(10, (value.expires_in ?? 900) - 60) * 1_000;
  }

  async function start(): Promise<string> {
    const connection = new URL(url!);
    connection.searchParams.set('options', '-c search_path=' + schema);
    connection.searchParams.set('application_name', schema);
    const childPort = await port();

    // Do not inherit local provider credentials, paid integrations or deployment configuration.
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE)$/i.test(key)));
    const child = fork(new URL('../../dist/index.js', import.meta.url), [], {
      execArgv: [],
      env: {
        ...inherited, NODE_OPTIONS: '', NODE_ENV: 'test', PORT: String(childPort),
        DATABASE_CLIENT: 'pg', DATABASE_URL: connection.toString(),
        BILLING_CONFIG_runtime_migrations: 'explicit', BILLING_CONFIG_runtime_topology: 'multi',
        BILLING_CONFIG_rateLimits_storage: provider,
        BILLING_RATE_LIMIT_DIAGNOSTICS: 'true',
        BILLING_CONFIG_rateLimits_postgres_namespace: schema,
        ...(provider === 'redis' ? {
          BILLING_CONFIG_redis_url: process.env.INTEGRITY_REDIS_URL!,
          BILLING_CONFIG_redis_namespace: schema,
          BILLING_CONFIG_redis_allowUnauthenticatedDevelopment: 'true'
        } : {}),
        BILLING_CONFIG_telemetry_enabled: 'false',
        BILLING_CONFIG_http_host: '127.0.0.1', ADMIN_AUTH_MODE: 'local-dev', ADMIN_DEV_TOKEN: adminToken,
        BILLING_LOCAL_TOKEN_SECRET: 'owned-load-' + schema,
        STRIPE_ENABLED: 'false', PAYPAL_ENABLED: 'false',
        APPLE_IAP_ENABLED: 'false', GOOGLE_PLAY_ENABLED: 'false',
        BILLING_JOB_QUEUE_PROVIDER: 'database', BILLING_JOB_WORKER_ENABLED: 'true'
      },
      stdio: ['ignore', 'pipe', 'ignore', 'ipc']
    });
    children.push(child);
    captureDiagnostics(child);
    const base = `http://127.0.0.1:${childPort}`;

    for (let attempt = 0; attempt < 1_500; attempt++) {
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error('Owned compiled Billing exited before readiness; protected output omitted.');

      if (await fetch(base + '/ready', { signal: AbortSignal.timeout(1_000) })
        .then((response) => response.ok).catch(() => false))
        return base;

      await delay(100);
    }

    throw new Error('Owned compiled Billing readiness deadline exceeded.');
  }

  function captureDiagnostics(child: ChildProcess): void {
    let buffered = '';

    child.stdout?.on('data', (chunk: Buffer) => {
      buffered = (buffered + chunk.toString()).slice(-16_384);
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';

      for (const line of lines) {
        const prefix = 'BILLING_RATE_LIMIT_DIAGNOSTIC ';
        if (!line.startsWith(prefix))
          continue;

        try {
          const value = JSON.parse(line.slice(prefix.length)) as Record<string, unknown>;
          if (typeof value.reason === 'string' && diagnosticReasons.has(value.reason))
            diagnosticCounts[value.reason] = (diagnosticCounts[value.reason] ?? 0) + 1;
        } catch {
          // Arbitrary process output is never retained or forwarded.
        }
      }
    });
  }

  before(async function () {
    this.timeout(180_000);

    if (!url || !new URL(url).pathname.startsWith('/billing_integrity'))
      throw new Error('Explicit disposable integrity database required.');
    if (!['postgres', 'redis'].includes(provider) || (provider === 'redis' && !process.env.INTEGRITY_REDIS_URL))
      throw new Error('Explicit supported shared provider and its dependency required.');
    if (!['full', 'pressure-reproduction'].includes(profile))
      throw new Error('Unknown load profile; full qualification is the default.');

    schema = 'load_' + randomUUID().replaceAll('-', '');
    admin = knex({ client: 'pg', connection: url, pool: { min: 0, max: 1 } });
    await admin.schema.createSchema(schema);
    database = knex({
      client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 2 },
      migrations: {
        directory: fileURLToPath(new URL('../../src/db/migrations', import.meta.url)),
        schemaName: schema, loadExtensions: ['.ts']
      }
    });
    await database.migrate.latest();
    bases.push(await start());
    if (process.env.BILLING_LOAD_LOCK_SAMPLER === 'true') {
      lockSampler = new LoadLockSampler(createLoadDiagnosticsDatabase(url), schema);
      lockSampler.start();
    }

    expect((await call(bases[0]!, '/admin/products', {
      productCode: 'load_acceptance', name: 'Owned load acceptance', defaultProvider: 'stripe'
    }, true)).status).to.equal(201);

    const client = await call(bases[0]!, '/admin/service-clients', {
      clientId: 'load_acceptance', productCode: 'load_acceptance',
      allowedScopes: ['billing.usage.read', 'billing.usage.write']
    }, true);
    expect(client.status).to.equal(201);
    clientSecret = String(client.value.clientSecret);
    await refreshToken();

    for (let index = 0; index < 100; index++) {
      const external = 'synthetic-' + index;
      const [row] = await database('billing_accounts').insert({
        product_code: 'load_acceptance', external_account_id: external, external_account_type: 'user'
      }).returning('id');
      const id = Number(row.id);

      await new UsageDao(database).grantCredits({
        productCode: 'load_acceptance', billingAccountId: id, meterCode: 'ai_credits',
        grantType: 'purchased_topup', amount: 1_000_000, sourceType: 'purchase', sourceId: external
      });
      accounts.push({ external, id, spent: 0 });
    }
  });

  after(async function () {
    this.timeout(90_000);
    await Promise.allSettled(pending);

    let reconciliationFailure: unknown;
    try {
      if (accounts.length === 100)
        await reconcile();
    } catch (error: unknown) {
      reconciliationFailure = error;
    }

    await stopChildren();
    await lockSampler?.stop();
    await database?.destroy();
    if (admin && schema)
      await admin.schema.dropSchemaIfExists(schema, true);
    await admin?.destroy();

    if (reconciliationFailure)
      throw reconciliationFailure;
  });

  async function stopChildren(): Promise<void> {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null)
        continue;

      const stopped = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      const timer = setTimeout(() => child.kill('SIGKILL'), 32_000);
      child.kill('SIGTERM');
      await stopped;
      clearTimeout(timer);
    }

  }

  async function reconcile(): Promise<void> {
    // available expires old holds. Finish those mutations before taking the
    // reservation/event snapshot so every comparison observes the same state.
    const balances = new Map<number, number>();
    for (const account of accounts) {
      balances.set(account.id, await new UsageDao(database).available('load_acceptance', account.id, 'ai_credits'));
    }
    const reservations: Reservation[] = await database('billing_usage_reservations')
      .select('billing_account_id', 'reservation_id', 'status', 'reserved_quantity', 'committed_quantity');
    const events: Event[] = await database('billing_usage_events')
      .select('billing_account_id', 'reservation_id', 'quantity');
    const committedRows = reservations.filter((row) => row.status === 'committed');
    const reservedRows = reservations.filter((row) => row.status === 'reserved');
    const discrepancies = eventDiscrepancies(committedRows, events) + balanceDiscrepancies(committedRows, reservedRows, balances);

    console.info('BILLING_SHARED_STATE_LOAD_TOTAL ' + JSON.stringify({
      provider, profile, accounts: accounts.length, responseConfirmedCommits: committed,
      durableCommits: committedRows.length, unfinishedReservations: reservedRows.length,
      financialDiscrepancies: discrepancies,
      lockSamplerCumulative: lockSampler?.summary(),
      qualified: finalQualified(discrepancies, reservedRows.length, committedRows.length)
    }));
    expect(discrepancies, 'Durable event/credit reconciliation differs.').to.equal(0);
    expect(reservedRows.length, 'Unfinished reservations remain.').to.equal(0);
    expect(committedRows.length, 'Response-confirmed and durable commit counts differ.').to.equal(committed);
  }

  function finalQualified(discrepancies: number, unfinished: number, durable: number): boolean {
    return profile === 'full' && campaignQualified(stages) && discrepancies === 0 && unfinished === 0 && durable === committed;
  }

  function eventDiscrepancies(committedRows: Reservation[], events: Event[]): number {
    const byReservation = new Map(events.map(row => [String(row.reservation_id), row]));
    let discrepancies = events.length - byReservation.size + Number(events.length !== committedRows.length);
    for (const row of committedRows) {
      const event = byReservation.get(String(row.reservation_id));
      if (!event || Number(event.quantity) !== Number(row.committed_quantity)
        || Number(event.billing_account_id) !== Number(row.billing_account_id)) discrepancies++;
    }
    return discrepancies;
  }

  function balanceDiscrepancies(committedRows: Reservation[], reservedRows: Reservation[], balances: Map<number, number>): number {
    let discrepancies = 0;
    for (const account of accounts) {
      const spent = committedRows.filter(row => Number(row.billing_account_id) === account.id)
        .reduce((sum, row) => sum + Number(row.committed_quantity), 0);
      const held = reservedRows.filter(row => Number(row.billing_account_id) === account.id)
        .reduce((sum, row) => sum + Number(row.reserved_quantity), 0);
      if (balances.get(account.id) !== 1_000_000 - spent - held || spent < account.spent) discrepancies++;
    }
    return discrepancies;
  }

  async function runStage(stage: Stage): Promise<void> {
    diagnosticCounts = {};
    const latencies: number[] = [];
    const statuses: Record<string, number> = {};
    const failureCodes: Record<string, number> = {};
    let outstandingMaximum = 0;
    let connectionMaximum = 0;
    let lockWaitMaximum = 0;
    const started = performance.now();
    // Every twenty scheduled operations produce exactly twenty-five HTTP calls:
    // four reserve/commit pairs and one duplicate commit. Pace actual HTTP work,
    // not logical workflows, at the requested tier without changing live budgets.
    const operationsPerSecond = stage.requestsPerSecond / 1.25;
    const count = stage.seconds * operationsPerSecond;

    async function measure(operation: () => Promise<Result>): Promise<Result> {
      const before = performance.now();
      const result = await operation().catch(() => {
        failureCodes.http_transport = (failureCodes.http_transport ?? 0) + 1;
        throw new Error('HTTP transport or response shape failed; protected output omitted.');
      });
      latencies.push(performance.now() - before);
      statuses[result.status] = (statuses[result.status] ?? 0) + 1;
      if (result.status >= 400) {
        const code = typeof result.value.code === 'string' && /^[a-z_]{1,80}$/.test(result.value.code)
          ? result.value.code : 'unclassified';
        failureCodes[code] = (failureCodes[code] ?? 0) + 1;
      }

      return result;
    }

    async function request(index: number): Promise<void> {
      // At 30 scheduled operations/second this keeps even the hot account's
      // reserve/commit/replay traffic below its unchanged 300/minute budget.
      const account = accounts[index % 30 === 0 ? 0 : index % accounts.length]!;
      const base = bases[index % stage.replicas]!;

      if (index % 5 !== 0) {
        const result = await measure(() => call(base, '/internal/usage/quote', {
          accountId: account.external, featureKey: 'ai.chat', quantity: 1
        }));
        expect(result.status).to.equal(200);

        return;
      }

      const reserved = await measure(() => call(base, '/internal/usage/reserve', {
        accountId: account.external, featureKey: 'ai.chat', quantity: 1,
        idempotencyKey: schema + '-' + index
      }));
      expect(reserved.status).to.be.within(200, 299);
      const body = { reservationId: reserved.value.reservationId, actualQuantity: 1 };
      const result = await measure(() => call(bases[(index + 1) % stage.replicas]!, '/internal/usage/commit', body));
      expect(result.status).to.be.within(200, 299);

      account.spent++;
      committed++;

      if (index % 20 === 0) {
        const duplicate = await measure(() => call(base, '/internal/usage/commit', body));
        expect(duplicate.status).to.be.within(200, 299);
      }

    }

    let unexpectedErrors = 0;
    async function sampleDatabase(): Promise<void> {
      try {
        const result = await admin.raw("select count(*)::int as connections, count(*) filter (where wait_event_type = 'Lock')::int as lock_waits from pg_stat_activity where datname = current_database()");
        connectionMaximum = Math.max(connectionMaximum, Number(result.rows[0].connections));
        lockWaitMaximum = Math.max(lockWaitMaximum, Number(result.rows[0].lock_waits));
      } catch {
        unexpectedErrors++;
        failureCodes.database_sample = (failureCodes.database_sample ?? 0) + 1;
      }
    }

    for (let index = 0; index < count; index++) {
      try {
        await refreshToken();
      } catch {
        unexpectedErrors++;
        failureCodes.oauth_refresh = (failureCodes.oauth_refresh ?? 0) + 1;
        break;
      }
      const due = started + index * 1_000 / operationsPerSecond;
      await delay(Math.max(0, due - performance.now()));

      if (pending.size >= 64) {
        unexpectedErrors++;
        failureCodes.load_admission = (failureCodes.load_admission ?? 0) + 1;
        continue;
      }

      const operation = request(requestIndex++).catch(() => { unexpectedErrors++; });
      pending.add(operation);
      void operation.finally(() => pending.delete(operation));
      outstandingMaximum = Math.max(outstandingMaximum, pending.size);

      if (index % (stage.requestsPerSecond * 10) === 0) {
        await sampleDatabase();
      }
    }
    await Promise.all(pending);
    latencies.sort((left, right) => left - right);

    const percentile = (fraction: number) => Math.round(latencies[Math.max(0, Math.ceil(latencies.length * fraction) - 1)] ?? 0);
    const evidence = {
      ...stage, provider, httpRequests: latencies.length, elapsedSeconds: Math.round((performance.now() - started) / 1_000),
      p95Milliseconds: percentile(0.95), p99Milliseconds: percentile(0.99), statuses,
      outstandingMaximum, connectionMaximum, lockWaitMaximum, unexpectedErrors,
      diagnostics: diagnosticCounts, failureCodes,
      lockSamplerCumulative: lockSampler?.summary(),
      qualified: false
    };
    evidence.qualified = trafficQualified(evidence);
    stages.push(evidence);
    console.info('BILLING_SHARED_STATE_LOAD ' + JSON.stringify(evidence));
    if (profile === 'pressure-reproduction')
      expect(evidence.qualified, 'Pressure stage failed its unchanged HTTP/error/latency budgets.').to.equal(true);
  }

  it('preserves exact finances through single/dual replicas, stepped traffic and one-hour soak', async () => {
    if (profile === 'pressure-reproduction') {
      await runStage({ replicas: 1, requestsPerSecond: 15, seconds: 600, name: 'pressure-reproduction' });

      return;
    }
    for (const replicas of [1, 2]) {
      if (replicas === 2)
        bases.push(await start());

      await runStage({ replicas, requestsPerSecond: 5, seconds: 300, name: 'warm-up' });

      for (const requestsPerSecond of [5, 15, 30])
        await runStage({ replicas, requestsPerSecond, seconds: 600, name: 'stepped' });
    }

    await runStage({ replicas: 2, requestsPerSecond: 15, seconds: 3_600, name: 'soak' });

    expect(campaignQualified(stages), 'At least one full-campaign tier is unqualified; remaining tiers were still collected.')
      .to.equal(true);
  });
});
