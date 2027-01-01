import { fileURLToPath } from 'node:url';
import { SignJWT, decodeJwt } from 'jose';
import { readFileSync } from 'node:fs';
import { stripeSandboxAcceptance } from './fixtures/stripe-sandbox.js';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fork, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import { UsageDao } from '../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { JobDao } from '../../src/modules/jobs/infrastructure/persistence/JobDao.js';
import { CompiledRequestDiagnostics } from './fixtures/CompiledRequestDiagnostics.js';

const url = process.env.INTEGRITY_DATABASE_URL;
const limiterStorage = process.env.INTEGRITY_RATE_LIMIT_STORAGE ?? (process.env.INTEGRITY_REDIS_URL ? 'redis' : 'memory');
const stripeKey = process.env.INTEGRITY_STRIPE_KEY_FILE
  ? readFileSync(process.env.INTEGRITY_STRIPE_KEY_FILE, 'utf8').trim()
  : '';
if (stripeKey && !stripeKey.startsWith('sk_test_')) throw new Error('Refusing live Stripe credentials.');

const startupDiagnosticsEnabled = process.env.BILLING_PROCESS_STARTUP_DIAGNOSTICS === 'true';
const startupPhaseDiagnosticsEnabled = startupDiagnosticsEnabled &&
  process.env.BILLING_PROCESS_STARTUP_PHASE_DIAGNOSTICS === 'true';
const startupPhases = new Set([
  'preload-ready', 'config-ready', 'dependencies-ready',
  'telemetry-start', 'telemetry-complete', 'schema-start', 'schema-complete',
  'scheduler-start', 'scheduler-complete', 'listen-requested'
]);
const startupBooleanNames = [
  'portMatchesExpected', 'databasePostgres', 'migrationsExplicit',
  'memoryRateLimits', 'providersDisabled', 'telemetryDisabled'
] as const;
type StartupOutput = {
  kind: string;
  count?: number;
  name?: string;
  code?: string;
  phase?: string;
} & Partial<Record<typeof startupBooleanNames[number], boolean>>;
const diagnosticErrorCodes = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EADDRINUSE', 'ENOTFOUND', 'ETIMEDOUT',
  'EACCES', 'ENOENT', 'ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'
]);
const diagnosticErrorNames = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError']);

function diagnosticError(error: unknown): { name: string; code: string } {
  if (!(error instanceof Error))
    return { name: 'unknown', code: 'unknown' };

  const cause = error.cause instanceof Error ? error.cause : error;
  const code = 'code' in cause ? cause.code : undefined;

  return {
    name: diagnosticErrorNames.has(error.name) ? error.name : 'unknown',
    code: typeof code === 'string' && diagnosticErrorCodes.has(code) ? code : 'unknown'
  };
}

class CompiledStartupDiagnostics {
  private readonly started = performance.now();
  private readonly probes: Array<{ attempt: number; elapsedMs: number; status?: number; code?: string }> = [];
  private readonly output: StartupOutput[] = [];
  private readonly lifecycle: Array<{ kind: string; elapsedMs: number; name?: string; code?: string }> = [];
  private pendingLine = '';

  constructor(private readonly child: ChildProcess, private readonly port: number) {
    child.once('spawn', () => this.lifecycle.push({ kind: 'spawn', elapsedMs: this.elapsed() }));
    child.once('error', (error) => this.lifecycle.push({
      kind: 'error',
      elapsedMs: this.elapsed(),
      ...diagnosticError(error)
    }));
    child.stdout?.on('data', (chunk: Buffer) => this.observeOutput(chunk));
  }

  probe(attempt: number, status: number): void {
    if (this.probes.length < 100)
      this.probes.push({ attempt, elapsedMs: this.elapsed(), status });
  }

  networkFailure(attempt: number, error: unknown): void {
    if (this.probes.length < 100) {
      this.probes.push({ attempt, elapsedMs: this.elapsed(), code: diagnosticError(error).code });
    }
  }

  emit(outcome: 'ready' | 'exited' | 'timed-out'): void {
    console.info('BILLING_PROCESS_STARTUP_DIAGNOSTIC ' + JSON.stringify({
      outcome,
      pid: this.child.pid ?? null,
      executable: process.execPath,
      module: fileURLToPath(new URL('../../dist/index.js', import.meta.url)),
      elapsedMs: this.elapsed(),
      exitCode: this.child.exitCode,
      signalCode: this.child.signalCode,
      probes: this.probes,
      lifecycle: this.lifecycle,
      output: this.output
    }));
  }

  private elapsed(): number {
    return Math.round(performance.now() - this.started);
  }

  private observeOutput(chunk: Buffer): void {
    const lines = (this.pendingLine + chunk.toString('utf8')).split(/\r?\n/);

    this.pendingLine = lines.pop() ?? '';

    if (this.pendingLine.length > 1024)
      this.pendingLine = '';

    for (const line of lines) {
      if (this.output.length >= 20)
        continue;

      const record = this.classifyOutput(line);

      if (record)
        this.output.push(record);
    }
  }

  private classifyOutput(line: string): StartupOutput | undefined {
    if (line.startsWith('BILLING_STARTUP_PHASE '))
      return this.classifyPhase(line);

    if (line === `Billing API listening on http://localhost:${this.port}`)
      return { kind: 'listening' };

    const dotenvCount = /(?:injected|injecting) env \((\d{1,4})\)/.exec(line);

    if (dotenvCount)
      return { kind: 'dotenv', count: Number(dotenvCount[1]) };

    const name = /\b(Error|TypeError|RangeError|SyntaxError|AbortError)\b/.exec(line)?.[1];

    if (!name)
      return undefined;

    const code = /\b(ECONNREFUSED|ECONNRESET|EADDRINUSE|ENOTFOUND|ETIMEDOUT|EACCES|ENOENT|ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED)\b/.exec(line)?.[1];

    return { kind: 'error', name, code: code ?? 'unknown' };
  }

  private classifyPhase(line: string): StartupOutput | undefined {
    if (!startupPhaseDiagnosticsEnabled || line.length > 1024)
      return undefined;

    try {
      const value: unknown = JSON.parse(line.slice('BILLING_STARTUP_PHASE '.length));

      if (!value || typeof value !== 'object' || !('phase' in value) ||
        typeof value.phase !== 'string' || !startupPhases.has(value.phase))
        return undefined;

      const record: StartupOutput = { kind: 'phase', phase: value.phase };
      this.copyFlags(record, value as Record<string, unknown>);

      return record;
    } catch {
      return undefined;
    }
  }

  private copyFlags(record: StartupOutput, flags: Record<string, unknown>): void {
    for (const name of startupBooleanNames) {
      if (typeof flags[name] === 'boolean')
        record[name] = flags[name];
    }
  }
}

(url && process.env.BILLING_RUN_PROCESS_ACCEPTANCE === 'true' ? describe : describe.skip)(
  'Billing compiled process acceptance',
  function () {
    this.timeout(limiterStorage === 'postgres' ? 180_000 : 45_000);
    const adminToken = randomUUID();
    let admin: Knex;
    let db: Knex;
    let schema: string;
    let token: string;
    let clientSecret: string;
    const children: ChildProcess[] = [];
    const bases: string[] = [];
    const latencies: number[] = [];
    const reportRequestFailure = (record: Record<string, string | number>) =>
      console.info('BILLING_PROCESS_REQUEST_FAILURE ' + JSON.stringify(record));
    const requestDiagnostics = new CompiledRequestDiagnostics(reportRequestFailure);
    async function call(base: string, path: string, body?: unknown, auth = token, adminRequest = false) {
      const started = performance.now();
      const response = await fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          'content-type': 'application/json',
          ...(adminRequest ? { 'x-billing-admin': adminToken } : auth ? { authorization: 'Bearer ' + auth } : {})
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      const value = await response.json();
      const durationMs = performance.now() - started;
      latencies.push(durationMs);
      requestDiagnostics.response(path, response.status, value, durationMs);
      return { status: response.status, value };
    }
    function processOptions(port: number, limiterPoolMax?: 8 | 16) {
      const connection = new URL(url!);
      connection.searchParams.set('options', '-c search_path=' + schema);
      return {
        execArgv: startupPhaseDiagnosticsEnabled
          ? ['--import', new URL('./fixtures/billing-startup-preload.mjs', import.meta.url).href]
          : [],
        env: {
          ...process.env,
          NODE_OPTIONS: '',
          NODE_ENV: 'test',
          DATABASE_CLIENT: 'pg',
          DATABASE_URL: connection.toString(),
          BILLING_CONFIG_runtime_migrations: 'explicit',
          BILLING_CONFIG_rateLimits_storage: limiterStorage,
          BILLING_CONFIG_rateLimits_postgres_namespace: schema,
          ...(limiterPoolMax === undefined ? {} : {
            BILLING_CONFIG_rateLimits_postgres_poolMax: String(limiterPoolMax)
          }),
          BILLING_CONFIG_telemetry_enabled: 'false',
          ...(limiterStorage !== 'memory' ? { BILLING_CONFIG_runtime_topology: 'multi' } : {}),
          ...(limiterStorage === 'redis' && process.env.INTEGRITY_REDIS_URL
            ? {
                BILLING_CONFIG_runtime_topology: 'multi',
                BILLING_CONFIG_rateLimits_storage: 'redis',
                BILLING_CONFIG_redis_url: process.env.INTEGRITY_REDIS_URL,
                BILLING_CONFIG_redis_namespace: schema,
                BILLING_CONFIG_redis_mode: process.env.INTEGRITY_REDIS_MODE ?? 'standalone',
                BILLING_CONFIG_redis_allowUnauthenticatedDevelopment: 'true'
              }
            : {}),
          PORT: String(port),
          BILLING_CONFIG_http_host: '127.0.0.1', ADMIN_AUTH_MODE: 'local-dev',
          ADMIN_DEV_TOKEN: adminToken,
          BILLING_LOCAL_TOKEN_SECRET: 'disposable-integrity-token-secret',
          STRIPE_ENABLED: stripeKey ? 'true' : 'false',
          STRIPE_SECRET_KEY: stripeKey,
          STRIPE_WEBHOOK_SECRET: 'whsec_integrity_local_only',
          BILLING_RETURN_DESTINATIONS: JSON.stringify({ integrity: ['http://localhost:5173/account'] }),
          PAYPAL_ENABLED: 'false',
          APPLE_IAP_ENABLED: 'false',
          GOOGLE_PLAY_ENABLED: 'false',
          BILLING_JOB_QUEUE_PROVIDER: 'database',
          BILLING_JOB_QUEUE_NAME: 'billing',
          BILLING_JOB_WORKER_ENABLED: 'true'
        },
        stdio: ['ignore', startupDiagnosticsEnabled ? 'pipe' : 'ignore', 'inherit', 'ipc'] as const
      };
    }

    // Let the OS exclude reserved ranges (including Windows container ports).
    // Allocate separately for each child. An adjacent port may already be in use.
    async function freeLoopbackPort(): Promise<number> {
      const listener = createServer().listen(0, '127.0.0.1');
      await once(listener, 'listening');
      const address = listener.address();
      await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
      if (!address || typeof address === 'string') throw new Error('Missing loopback port.');
      return address.port;
    }

    async function start(port: number, limiterPoolMax?: 8 | 16) {
      const initialPostgres = limiterStorage === 'postgres' && children.length === 0;
      const started = performance.now();
      let observedWarmup = false;
      const options = processOptions(port, limiterPoolMax);
      const child = fork(new URL('../../dist/index.js', import.meta.url), [], {
        ...options, stdio: [...options.stdio]
      });

      children.push(child);

      const diagnostics = startupDiagnosticsEnabled ? new CompiledStartupDiagnostics(child, port) : undefined;
      const requests = new CompiledRequestDiagnostics(reportRequestFailure);
      child.stdout?.on('data', (chunk: Buffer) => requests.observeOutput(chunk));
      const base = `http://127.0.0.1:${port}`;

      const attempts = limiterStorage === 'postgres' ? 1500 : 100;
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (child.exitCode !== null) {
          diagnostics?.emit('exited');

          throw new Error('Compiled Billing exited before readiness.');
        }

        if (
          await fetch(base + '/ready')
            .then((r) => {
              diagnostics?.probe(attempt, r.status);
              observedWarmup ||= r.status === 503;

              return r.ok;
            })
            .catch((error: unknown) => {
              diagnostics?.networkFailure(attempt, error);

              return false;
            })
        ) {
          diagnostics?.emit('ready');
          verifyNaturalWarmup(initialPostgres, observedWarmup, started);

          return base;
        }

        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      diagnostics?.emit('timed-out');

      throw new Error('Compiled Billing readiness timed out.');
    }

    function verifyNaturalWarmup(initialPostgres: boolean, observedWarmup: boolean, started: number) {
      if (!initialPostgres) return;

      expect(observedWarmup, 'fresh PostgreSQL markers reject readiness during natural quarantine').to.equal(true);
      expect(performance.now() - started).to.be.at.least(59000);
    }

    before(async () => {
      if (!url || !new URL(url).pathname.startsWith('/billing_integrity'))
        throw new Error('Disposable database required.');
      schema = 'http_' + randomUUID().replaceAll('-', '');
      admin = knex({ client: 'pg', connection: url });
      await admin.schema.createSchema(schema);
      db = knex({
        client: 'pg',
        connection: url,
        searchPath: [schema],
        migrations: {
          directory: fileURLToPath(new URL('../../src/db/migrations', import.meta.url)),
          schemaName: schema,
          loadExtensions: ['.ts']
        }
      });
      await db.migrate.latest();
      bases.push(await start(await freeLoopbackPort()));
      bases.push(await start(await freeLoopbackPort()));
      expect(
        (
          await call(
            bases[0]!,
            '/admin/products',
            { productCode: 'integrity', name: 'Disposable integrity', defaultProvider: 'stripe' },
            '',
            true
          )
        ).status
      ).to.equal(201);
      const client = await call(
        bases[0]!,
        '/admin/service-clients',
        {
          clientId: 'integrity',
          productCode: 'integrity',
          allowedScopes: [
            'billing.usage.read',
            'billing.usage.write',
            'billing.checkout.create',
            'billing.portal.create'
          ]
        },
        '',
        true
      );
      clientSecret = client.value.clientSecret;
      const response = await fetch(bases[0] + '/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: 'integrity',
          client_secret: client.value.clientSecret,
          scope: 'billing.usage.read billing.usage.write billing.checkout.create billing.portal.create'
        })
      });
      expect(response.status).to.equal(200);
      token = (await response.json()).access_token;
    });
    async function stop(child: ChildProcess): Promise<void> {
      if (child.exitCode !== null || child.signalCode !== null) return;

      const stopped = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      const timer = setTimeout(() => child.kill('SIGKILL'), 32_000);
      child.kill('SIGTERM');
      await stopped;
      clearTimeout(timer);
    }
    after(async () => {
      for (const child of children) await stop(child);
      await db?.destroy();
      if (admin && schema) await admin.schema.dropSchemaIfExists(schema, true);
      await admin?.destroy();
    });
    async function account(external: string) {
      const [row] = await db('billing_accounts')
        .insert({ product_code: 'integrity', external_account_id: external, external_account_type: 'user' })
        .returning('id');
      await new UsageDao(db).grantCredits({
        productCode: 'integrity',
        billingAccountId: Number(row.id),
        meterCode: 'ai_credits',
        grantType: 'purchased_topup',
        amount: 100,
        sourceType: 'purchase',
        sourceId: external
      });
      return Number(row.id);
    }
    const reserve = (base: string, external: string, key: string, quantity: number) =>
      call(base, '/internal/usage/reserve', {
        accountId: external,
        featureKey: 'ai.chat',
        quantity,
        idempotencyKey: key
      });
    it('rejects unauthenticated and invalid service credentials over real HTTP', async () => {
      expect(
        (await call(bases[0]!, '/internal/usage/quote', { accountId: 'missing', featureKey: 'ai.chat' }, '')).status
      ).to.equal(401);
      expect(
        (
          await call(
            bases[1]!,
            '/internal/usage/quote',
            { accountId: 'missing', featureKey: 'ai.chat' },
            'expired.invalid.token'
          )
        ).status
      ).to.equal(401);
    });
    it('starts configured limiter pool 16 after pool 8 with persisted PostgreSQL policy and counters', async function () {
      if (limiterStorage !== 'postgres') this.skip();

      // The shared fixture has naturally matured already. This checks a stopped
      // process replacement, not fresh-marker quarantine or sixteen held leases.
      const addedChildrenStart = children.length;
      try {
        const port = await freeLoopbackPort();
        const base = await start(port, 8);
        const original = children.at(-1)!;
        const external = 'configured-pool-replacement';
        await account(external);
        const quote = () => call(base, '/internal/usage/quote', { accountId: external, featureKey: 'ai.chat' });
        const ready = async () => {
          const response = await fetch(base + '/ready');
          expect(response.status).to.equal(200);
          expect(response.headers.get('content-type')).to.match(/^application\/json\b/i);
          expect(await response.json()).to.deep.equal({ status: 'ok' });
        };
        await ready();
        const health = await call(base, '/health');
        expect(health.status).to.equal(200);
        // Plain compiler output has no image-owned release.json; null is valid here.
        const releaseId: unknown = health.value.releaseId;
        expect(releaseId === null || (typeof releaseId === 'string' && /^[a-f0-9]{32}$/.test(releaseId))).to.equal(true);
        expect((await quote()).status).to.equal(200);
        const digest = createHash('sha256').update(JSON.stringify(['integrity', external])).digest('hex');
        const counter = () => db('rate_limit_counters').where({ namespace: schema, budget: 'account', digest }).first('hits', 'reset_at');
        // Extend only this synthetic row so legitimate 60s expiry cannot masquerade
        // as state loss during the existing bounded process-start wait.
        expect(await db('rate_limit_counters').where({ namespace: schema, budget: 'account', digest })
          .update({ reset_at: db.raw("clock_timestamp() + interval '5 minutes'") })).to.equal(1);
        const before = await counter();
        expect(Number(before.hits)).to.equal(1);
        const policy = await db('runtime_shared_state').select('fingerprint', 'storage', 'namespace');
        expect(policy).to.have.length(1);

        await stop(original);
        expect(await start(port, 16)).to.equal(base);
        for (let probe = 0; probe < 3; probe++) await ready();
        expect((await call(base, '/health')).value.releaseId).to.equal(health.value.releaseId);
        expect(await db('runtime_shared_state').select('fingerprint', 'storage', 'namespace')).to.deep.equal(policy);
        expect(await counter()).to.deep.equal(before);
        expect((await quote()).status).to.equal(200);
        expect(Number((await counter()).hits)).to.equal(2);
      } finally {
        for (const child of children.slice(addedChildrenStart)) await stop(child);
      }
    });
    it('shares an account budget across two compiled APIs and retains it after process replacement', async function () {
      if (limiterStorage === 'memory') this.skip();
      const external = 'shared-rate-limit';
      const quote = (base: string) => call(base, '/internal/usage/quote', { accountId: external, featureKey: 'ai.chat' });
      const digest = createHash('sha256').update(JSON.stringify(['integrity', external])).digest('hex');
      let resetAt: Date | undefined;
      async function verifyCounter(hits: number) {
        if (limiterStorage !== 'postgres') return;
        const row = await db('rate_limit_counters').where({ namespace: schema, budget: 'account', digest })
          .first('hits', 'reset_at');
        expect(row, 'shared account counter').to.be.an('object');
        resetAt ??= row.reset_at;
        expect(row.reset_at, 'shared account window changed').to.deep.equal(resetAt);
        expect(Number(row.hits), 'shared account hits').to.equal(hits);
      }
      for (let batch = 0; batch < 15; batch++) {
        const values = await Promise.all(Array.from({ length: 20 }, (_, index) => quote(bases[index % 2]!)));
        // A request rejected before account admission must not count toward the 300 quotes.
        const unexpected = values.map(value => value.status).filter(status => status !== 200);
        expect(unexpected, `unexpected quote statuses in batch ${batch + 1}`).to.deep.equal([]);
        await verifyCounter((batch + 1) * values.length);
      }
      expect((await quote(bases[1]!)).status).to.equal(429);
      await verifyCounter(301);
      const original = children[0]!;
      const stopped = new Promise<void>(resolve => original.once('exit', () => resolve()));
      original.kill('SIGTERM');
      await stopped;
      bases[0] = await start(await freeLoopbackPort());
      children[0] = children.pop()!;
      await verifyCounter(301);
      expect((await quote(bases[0]!)).status).to.equal(429);
      await verifyCounter(302);
    });
    it('rejects expired credentials, wrong scopes and cross-product commits', async () => {
      const expired = await new SignJWT({ ...decodeJwt(token), exp: Math.floor(Date.now() / 1000) - 60 })
        .setProtectedHeader({ alg: 'HS256' })
        .sign(new TextEncoder().encode('disposable-integrity-token-secret'));
      expect(
        (await call(bases[0]!, '/internal/usage/quote', { accountId: 'missing', featureKey: 'ai.chat' }, expired))
          .status
      ).to.equal(401);
      async function issue(id: string, secret: string, scope: string) {
        const response = await fetch(bases[0] + '/oauth/token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: secret, scope })
        });
        expect(response.status).to.equal(200);
        return (await response.json()).access_token as string;
      }
      const readOnly = await issue('integrity', clientSecret, 'billing.usage.read');
      expect(
        (
          await call(
            bases[0]!,
            '/internal/usage/reserve',
            { accountId: 'missing', featureKey: 'ai.chat', quantity: 1, idempotencyKey: 'scope' },
            readOnly
          )
        ).status
      ).to.equal(403);
      await account('ownership');
      const hold = await reserve(bases[0]!, 'ownership', 'ownership', 40);
      await call(
        bases[0]!,
        '/admin/products',
        { productCode: 'other', name: 'Other disposable product', defaultProvider: 'stripe' },
        '',
        true
      );
      const other = await call(
        bases[0]!,
        '/admin/service-clients',
        { clientId: 'other', productCode: 'other', allowedScopes: ['billing.usage.write'] },
        '',
        true
      );
      const otherToken = await issue('other', other.value.clientSecret, 'billing.usage.write');
      const rejected = await call(
        bases[1]!,
        '/internal/usage/commit',
        { reservationId: hold.value.reservationId, actualQuantity: 40 },
        otherToken
      );
      expect([403, 404]).to.include(rejected.status);
      expect(
        (await db('billing_usage_reservations').where({ reservation_id: hold.value.reservationId }).first()).status
      ).to.equal('reserved');
    });
    it('rejects excess reservations across two independent compiled servers', async () => {
      const id = await account('reserve-race');
      const results = await Promise.all([
        reserve(bases[0]!, 'reserve-race', 'a', 80),
        reserve(bases[1]!, 'reserve-race', 'b', 80)
      ]);
      expect(results.filter((r) => r.status < 300)).to.have.length(1);
      expect(await new UsageDao(db).available('integrity', id, 'ai_credits')).to.equal(20);
    });
    it('keeps balances exact during a bounded single-instance concurrent workload', async () => {
      const samples: Array<{ connections: number; lock_waits: number }> = [];
      let sampling: Promise<void> | undefined;
      const timer = setInterval(() => {
        if (sampling) return;
        sampling = admin
          .raw(
            "select count(*)::int as connections, count(*) filter (where wait_event_type = 'Lock')::int as lock_waits from pg_stat_activity where datname = current_database()"
          )
          .then((result) => {
            samples.push(result.rows[0]);
          })
          .finally(() => {
            sampling = undefined;
          });
      }, 25);
      try {
        for (let batch = 0; batch < 4; batch++)
          await Promise.all(
            Array.from({ length: 10 }, async (_, n) => {
              const external = `load-${batch}-${n}`;
              const id = await account(external);
              const holds = await Promise.all([
                reserve(bases[0]!, external, 'left', 40),
                reserve(bases[0]!, external, 'right', 40)
              ]);
              for (const hold of holds) expect(hold.status).to.be.within(200, 299);
              const commits = await Promise.all(
                holds.map((hold) =>
                  call(bases[0]!, '/internal/usage/commit', {
                    reservationId: hold.value.reservationId,
                    actualQuantity: 40
                  })
                )
              );
              for (const result of commits) expect(result.status).to.be.within(200, 299);
              expect(await new UsageDao(db).available('integrity', id, 'ai_credits')).to.equal(20);
              const totals = await db('billing_usage_events')
                .where({ billing_account_id: id })
                .sum({ total: 'quantity' });
              expect(Number(totals[0]?.total)).to.equal(80);
            })
          );
      } finally {
        clearInterval(timer);
        await sampling;
      }
      // Mandatory recovery scheduling may enqueue work during the workload. Observe
      // completion of this snapshot instead of requiring an instantaneously empty queue.
      const recoveryJob = await new JobDao(db).enqueue('billing', {
        jobType: 'provider-events.sweep',
        runAfter: new Date(Date.now() + 250)
      });
      const sampledJobs = await db('billing_jobs')
        .whereIn('status', ['queued', 'processing'])
        .select('id');
      const observedJobIds = [...new Set([recoveryJob.id, ...sampledJobs.map((job) => job.id)])];
      const drainStarted = performance.now();
      const drainDeadline = Date.now() + 15_000;
      let unfinishedJobs: Array<{ id: number; status: string }> = [];

      do {
        unfinishedJobs = await db('billing_jobs')
          .whereIn('id', observedJobIds)
          .whereNot('status', 'completed')
          .select('id', 'status');
        expect(unfinishedJobs.filter((job) => job.status === 'failed')).to.have.length(0);
        if (unfinishedJobs.length === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      } while (Date.now() < drainDeadline);

      expect(unfinishedJobs, 'Sampled background work must complete within three worker polls').to.have.length(0);
      const sorted = [...latencies].sort((a, b) => a - b);
      console.log(
        JSON.stringify({
          requests: sorted.length,
          latencyP95Ms: Math.round(sorted[Math.floor(sorted.length * 0.95)]!),
          maxMs: Math.round(sorted.at(-1)!),
          maxDatabaseConnections: Math.max(0, ...samples.map((s) => s.connections)),
          maxObservedLockWaiters: Math.max(0, ...samples.map((s) => s.lock_waits)),
          sampledJobs: observedJobIds.length,
          backlogDrainMs: Math.round(performance.now() - drainStarted),
          unfinishedJobs: unfinishedJobs.length
        })
      );
    });
    (stripeKey ? it : it.skip)(
      'completes real Stripe test checkout, refund, replay and portal acceptance',
      async function () {
        this.timeout(180_000);
        await stripeSandboxAcceptance({ key: stripeKey, base: bases[0]!, adminToken, token, db });
      }
    );
    it('drains an in-flight financial request and restarts with records intact', async function () {
      // Windows terminates processes for SIGTERM; it cannot exercise POSIX drain.
      if (process.platform === 'win32') this.skip();
      const external = 'draining';
      const id = await account(external);
      const hold = await reserve(bases[0]!, external, 'drain', 40);
      expect(hold.status).to.equal(201);
      const blocker = await db.transaction();
      await blocker('billing_accounts').where({ id }).forUpdate().first();
      const request = call(bases[0]!, '/internal/usage/commit', {
        reservationId: hold.value.reservationId,
        actualQuantity: 40
      });
      let waiting = false;
      for (let i = 0; i < 50 && !waiting; i++) {
        const result = await admin.raw(
          "select count(*)::int as count from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%billing_accounts%'"
        );
        waiting = Number(result.rows[0].count) > 0;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (!waiting) {
        await blocker.rollback();
        throw new Error('Request did not reach its database barrier.');
      }
      const child = children[0]!;
      const stopped = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
      child.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 100));
      try {
        expect(child.exitCode).to.equal(null);
      } finally {
        await blocker.commit();
      }
      expect((await request).status).to.equal(200);
      expect(await stopped).to.equal(0);
      const restarted = await start(Number(new URL(bases[0]!).port));
      const quote = await call(restarted, '/internal/usage/quote', {
        accountId: external,
        featureKey: 'ai.chat',
        quantity: 60
      });
      expect(quote.status).to.equal(200);
      expect(quote.value).to.include({ accountId: external, availableQuantity: 60, allowed: true });

      // A reservation alone also reduces the available balance. Verify the durable debit.
      const identity = { billing_account_id: id, reservation_id: hold.value.reservationId };
      const reservation = await db('billing_usage_reservations').where(identity).first();
      expect(reservation.status).to.equal('committed');
      expect(Number(reservation.committed_quantity)).to.equal(40);
      const events = await db('billing_usage_events').where(identity).select('quantity');
      expect(events).to.have.length(1);
      expect(Number(events[0]?.quantity)).to.equal(40);
    });
  }
);
