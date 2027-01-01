/**
 * Optional PostgreSQL exercise for the 12-to-120 character activity migration.
 * Uses two trusted compiled checkouts, an ephemeral loopback container, and
 * generated local credentials. Does not accept a database URL or a server URL.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

assert.equal(process.argv.length, 4, 'Supply a previous and a candidate build. See docs/credit-activity.md.');
const [previous, candidate] = process.argv.slice(2).map(dir => join(realpathSync(dir), 'apps/api'));
assert.notEqual(previous, candidate);
const widening = '20261231000100_billing_activity_meter_units.js';
function migrations(api) {
  for (const dir of [api, join(api, '../..')]) {
    assert(!readdirSync(dir).some(f => f === '.env' || /^config\..*\.yaml$/.test(f)), 'Use clean builds with no local settings.');
  }
  for (const file of ['index.js', 'worker.js', 'scripts/migrateDatabase.js']) {
    assert(existsSync(join(api, 'dist', file)), 'Build both checkouts first.');
  }
  return readdirSync(join(api, 'dist/db/migrations')).filter(f => f.endsWith('.js')).sort();
}
const before = migrations(previous);
assert(!before.includes(widening));
assert.deepEqual(migrations(candidate), [...before, widening]);
const { Client } = createRequire(join(candidate, 'package.json'))('pg');

const password = () => randomBytes(32).toString('hex');
const admin = password();
const dbPassword = password();
const dbName = 'billing_integrity_upgrade';
const restored = 'billing_integrity_restored';
const clients = new Set();
const children = new Set();
// Use a trusted installation path and a local engine even when a remote context is active.
const dockerPaths = {
  win32: ['C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe'],
  darwin: ['/Applications/Docker.app/Contents/Resources/bin/docker', '/opt/homebrew/bin/docker', '/usr/local/bin/docker'],
  linux: ['/usr/bin/docker', '/usr/local/bin/docker']
};
const cli = dockerPaths[process.platform]?.find(path => existsSync(path));
assert(cli, 'A standard installation of the Docker CLI is required.');
assert(!process.env.DOCKER_HOST, 'Unset DOCKER_HOST and select a local Docker context.');
const engine = execFileSync(cli, ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
  encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe']
}).trim();
assert(/^(?:unix:\/\/\/[^\r\n]+|npipe:\/\/\/\/\.\/pipe\/docker(?:_engine|DesktopLinuxEngine))$/.test(engine),
  'Select a local Docker context.');
const docker = (...args) => execFileSync(cli, ['--host', engine, ...args], {
  encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe']
}).trim();
let container;
let address;
const connection = (database, user = 'postgres', secret = dbPassword) =>
  'postgres://' + user + ':' + secret + '@' + address + '/' + database;

async function connect(...args) {
  const db = new Client({ connectionString: connection(...args), statement_timeout: 10000 });
  clients.add(db);
  await db.connect();
  return db;
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

// Child processes inherit no payment credentials, database settings, or preload hooks.
const keep = new Set(['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'SYSTEMROOT', 'COMSPEC']);
const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => keep.has(name.toUpperCase())));
function start(api, database, script, port, lockTest = false) {
  const url = new URL(connection(database));
  if (lockTest) url.searchParams.set('options', '-c lock_timeout=1500ms');
  const child = spawn(process.execPath, ['dist/' + script + '.js'], {
    cwd: api, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: {
      ...base, NODE_ENV: 'test', DATABASE_CLIENT: 'pg', DATABASE_URL: url.href,
      BILLING_CONFIG_runtime_migrations: 'explicit', BILLING_CONFIG_rateLimits_storage: 'memory',
      BILLING_CONFIG_http_host: '127.0.0.1', PORT: String(port), BILLING_CONFIG_telemetry_enabled: 'false',
      ADMIN_AUTH_MODE: 'local-dev', ADMIN_DEV_TOKEN: admin, BILLING_LOCAL_TOKEN_SECRET: password(),
      STRIPE_ENABLED: 'false', PAYPAL_ENABLED: 'false', APPLE_IAP_ENABLED: 'false', GOOGLE_PLAY_ENABLED: 'false',
      BILLING_JOB_QUEUE_PROVIDER: 'database', BILLING_JOB_WORKER_ENABLED: String(script === 'worker')
    }
  });
  children.add(child);
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', data => { output = (output + data.toString()).slice(-16384); });
  }
  const done = once(child, 'close').then(([code]) => {
    children.delete(child);
    return code;
  });
  return { child, done, output: () => output, origin: 'http://127.0.0.1:' + port };
}

async function migrate(api, database, lockTest = false) {
  const job = start(api, database, 'scripts/migrateDatabase', await freePort(), lockTest);
  const timeout = setTimeout(() => job.child.kill(), 90000);
  try {
    const status = await job.done;
    if (lockTest) {
      assert.notEqual(status, 0);
      assert.match(job.output(), /lock timeout|55P03/i);
    } else assert.equal(status, 0, 'Compiled migration failed.');
  } finally {
    clearTimeout(timeout);
  }
}

async function launch(api, database, script, incompatible) {
  const proc = start(api, database, script, await freePort());
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline && children.has(proc.child)) {
    if (script === 'worker') {
      if (proc.output().includes('Billing job worker started with database queue.')) {
        assert(!incompatible, 'Previous worker accepted an unknown schema.');
        return proc;
      }
    } else {
      const response = await fetch(proc.origin + '/ready', { signal: AbortSignal.timeout(3000) }).catch(() => null);
      if (response) await response.text();
      if (response?.status === 200) {
        assert(!incompatible, 'Previous server accepted an unknown schema.');
        return proc;
      }
    }
    await wait(200);
  }
  assert(incompatible && !children.has(proc.child), script + ' startup failed or timed out.');
  assert.notEqual(await proc.done, 0);
  assert.match(proc.output(), /Billing schema is incompatible/);
}

async function pair(api, database = dbName, incompatible = false) {
  const [server, worker] = await Promise.all(['index', 'worker'].map(script => launch(api, database, script, incompatible)));
  if (incompatible) return;
  assert(children.has(worker.child));
  for (const path of ['/live', '/ready', '/health']) {
    const res = await fetch(server.origin + path, { signal: AbortSignal.timeout(5000) });
    await res.text();
    assert.equal(res.status, 200);
  }
  return {
    async post(path, body, status = 201) {
      const res = await fetch(server.origin + '/admin/' + path, {
        method: 'POST', signal: AbortSignal.timeout(15000), redirect: 'error',
        headers: { 'x-billing-admin': admin, 'content-type': 'application/json' }, body: JSON.stringify(body)
      });
      await res.text();
      assert.equal(res.status, status, path);
    },
    async stop() {
      assert(children.has(worker.child));
      for (const p of [server, worker]) p.child.kill();
      await Promise.all([server.done, worker.done]);
    }
  };
}

const longMeter = 'm'.repeat(120);
function grant(service, sourceId, meterCode = longMeter, status = 201) {
  return service.post('accounts/member-7/usage/grants?productCode=example_sketch', {
    grantType: 'admin_grant', amount: 250, meterCode, sourceId
  }, status);
}

async function snapshot(db) {
  const tables = ['knex_migrations', 'billing_products', 'billing_accounts', 'billing_purchases',
    'billing_subscriptions', 'billing_credit_grants', 'billing_activity_events', 'billing_account_timeline_events'];
  const result = {};
  for (const table of tables) {
    const { rows } = await db.query('select to_jsonb(t)::text as item from ' + table + ' t order by id');
    result[table] = rows.map(row => row.item);
  }
  return result;
}

async function verify(db, source, remaining, events, timeline) {
  const { rows } = await db.query(
    'select g.remaining_amount::int as balance, g.meter_code, ' +
    "(select count(*)::int from billing_activity_events a where a.activity_type='credit_grant' " +
    "and a.related_resource_type='credit_grant' and a.related_resource_id=g.id::text and a.currency=g.meter_code) as events, " +
    "(select count(*)::int from billing_account_timeline_events t where t.related_resource_type='credit_grant' " +
    'and t.related_resource_id=g.id::text) as timeline from billing_credit_grants g where g.source_id=$1', [source]);
  assert.deepEqual(rows, [{ balance: remaining, meter_code: longMeter, events, timeline }]);
}

async function run() {
  container = docker('run', '--rm', '-d', '--pull=never', '--tmpfs', '/var/lib/postgresql:rw,size=512m',
    '-p', '127.0.0.1::5432', '-e', 'POSTGRES_DB=' + dbName, '-e', 'POSTGRES_PASSWORD=' + dbPassword, 'postgres:18');
  assert.match(container, /^[0-9a-f]{64}$/);
  address = docker('port', container, '5432/tcp');
  assert.match(address, /^127\.0\.0\.1:[0-9]+$/);
  const pg = (...args) => docker('exec', container, ...args);
  for (let i = 0; i < 90; i++) {
    try { pg('pg_isready', '-q', '-h', '127.0.0.1', '-U', 'postgres', '-d', dbName); break; }
    catch { await wait(500); }
  }
  await migrate(previous, dbName);
  const db = await connect(dbName);
  await db.query("insert into billing_products(product_code,name,default_provider) values ('example_sketch','Example','stripe')");
  await db.query("insert into billing_accounts(id,product_code,external_account_type,external_account_id) values (7,'example_sketch','user','member-7')");
  await db.query("insert into billing_subscriptions(billing_account_id,product_code,plan_code,provider,provider_subscription_id,status) values (7,'example_sketch','canvas','stripe','fixture-sub','active')");
  await db.query("insert into billing_purchases(billing_account_id,product_code,plan_code,provider,provider_checkout_session_id,amount,currency) values (7,'example_sketch','canvas','stripe','fixture-purchase',599,'usd')");
  const original = await pair(previous);
  await grant(original, 'short', 'render_units');
  // A historical 500 can leave a committed allowance. Do not grant it again to repair history.
  await grant(original, 'missing', longMeter, 500);
  await verify(db, 'missing', 250, 0, 0);
  await original.stop();
  const baseline = await snapshot(db);
  const width = async () => (await db.query("select character_maximum_length from information_schema.columns where table_schema='public' and table_name='billing_activity_events' and column_name='currency'")).rows[0].character_maximum_length;
  assert.equal(await width(), 12);

  await db.query('begin');
  try {
    await db.query('select 1 from billing_activity_events limit 1');
    await migrate(candidate, dbName, true);
  } finally { await db.query('rollback'); }
  assert.deepEqual(await snapshot(db), baseline);
  assert.equal(await width(), 12);
  await migrate(candidate, dbName);
  await migrate(candidate, dbName);
  const upgraded = await snapshot(db);
  assert.equal(await width(), 120);
  assert.equal(upgraded.knex_migrations.length, baseline.knex_migrations.length + 1);
  assert.deepEqual({ ...upgraded, knex_migrations: upgraded.knex_migrations.slice(0, -1) }, baseline);
  await pair(previous, dbName, true);

  const current = await pair(candidate);
  for (let i = 0; i < 2; i++) await current.post('billing-activity/backfill', {}, 200);
  await verify(db, 'missing', 250, 1, 0);
  await Promise.all([grant(current, 'fresh'), grant(current, 'fresh')]);
  await verify(db, 'fresh', 250, 1, 1);
  await db.query("update billing_credit_grants set remaining_amount=73 where source_id='fresh'");
  await current.stop();
  const expected = await snapshot(db);

  // Recovery uses a separate database. Never narrow the column or edit the migration catalog.
  const archive = '/var/lib/postgresql/fixture.dump';
  pg('pg_dump', '-U', 'postgres', '--format=custom', '--file=' + archive, dbName);
  pg('createdb', '-U', 'postgres', restored);
  pg('pg_restore', '--exit-on-error', '-U', 'postgres', '--dbname=' + restored, archive);
  const copy = await connect(restored);
  assert.deepEqual(await snapshot(copy), expected);
  const readSecret = password();
  await copy.query("create role fixture_reader login password '" + readSecret + "'");
  await copy.query('grant select on all tables in schema public to fixture_reader');
  const viewer = await connect(restored, 'fixture_reader', readSecret);
  assert.deepEqual(await snapshot(viewer), expected);
  await assert.rejects(viewer.query('update billing_credit_grants set remaining_amount=0 where false'), { code: '42501' });
  await assert.rejects(viewer.query('delete from knex_migrations where false'), { code: '42501' });
  await viewer.end();
  clients.delete(viewer);
  await migrate(candidate, restored);
  const resumed = await pair(candidate, restored);
  await grant(resumed, 'fresh');
  await verify(copy, 'fresh', 73, 1, 1);
  assert.deepEqual(await snapshot(copy), expected);
  await resumed.stop();
  console.log('PostgreSQL upgrade, blocked prior startup, recovery and replay passed.');
}

try {
  await run();
} finally {
  for (const child of children) child.kill();
  await Promise.allSettled([...clients].map(db => db.end()));
  if (container && /^[0-9a-f]{64}$/.test(container)) docker('stop', '--time', '2', container);
}
