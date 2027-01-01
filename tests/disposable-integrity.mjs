/** Disposable, offline integrity run. Never accept a database URL from the caller. */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { localDocker } from '../apps/api/test/integration/fixtures/docker-cli.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const api = join(root, 'apps', 'api');
const db = 'billing_integrity_ci';
const containers = [];
const password = randomBytes(24).toString('hex');
if (process.argv.length > 2) throw Error('The disposable runner does not accept command-line arguments.');
const cli = localDocker(process.env.BILLING_TEST_DOCKER_CLI);
const docker = (...args) => execFileSync(cli.executable, cli.args(...args),
  { env: cli.env, encoding: 'utf8', timeout: 45000 }).trim();
function fixture(image, port, ...options) {
  const id = docker('run', '--pull=never', '--rm', '-d', '-p', '127.0.0.1::' + port, ...options, image);
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Unexpected container identity');
  containers.push(id);
  const address = docker('port', id, port + '/tcp');
  if (!/^127\.0\.0\.1:[0-9]+$/.test(address)) throw Error('Expected loopback only');
  return [id, address];
}
const keep = ['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'SystemRoot', 'ComSpec', 'BILLING_TEST_STORE_PROFILE'];
const isolated = Object.fromEntries(keep.filter(k => process.env[k]).map(k => [k, process.env[k]]));
function run(file, settings) {
  const result = spawnSync(process.execPath, [join(root, 'node_modules/mocha/bin/mocha.js'),
    '--require', 'tsx', '--fail-zero', file], {
    cwd: api, stdio: 'inherit', env: {
      ...isolated, NODE_ENV: 'test', NODE_OPTIONS: '--conditions=development',
      DATABASE_CLIENT: 'sqlite', SQLITE_FILENAME: ':memory:', STRIPE_ENABLED: 'false',
      ADMIN_AUTH_MODE: 'local-dev', ADMIN_DEV_TOKEN: 'dev-admin-token',
      BILLING_LOCAL_TOKEN_SECRET: 'test-secret-for-billing', ...settings
    }
  });
  if (result.error || result.status !== 0) throw Error(file + ' failed');
}
for (const dir of [root, api]) {
  for (const filename of ['.env', 'config.local.yaml']) {
    if (existsSync(join(dir, filename))) throw Error('Use a clean checkout without local overrides');
  }
}
if (!existsSync(join(api, 'dist/index.js'))) throw Error('Build the workspaces first');
try {
  const [postgres, address] = fixture('postgres:18', 5432, '--tmpfs', '/var/lib/postgresql',
    '-e', 'POSTGRES_DB=' + db, '-e', 'POSTGRES_PASSWORD=' + password);
  const [, redis] = fixture('redis:7.4-alpine', 6379, '--tmpfs', '/data');
  for (let i = 0; i < 90; i++) {
    const ready = spawnSync(cli.executable, cli.args('exec', postgres, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', 'postgres', '-d', db),
      { env: cli.env, timeout: 10_000 });
    if (ready.status === 0) break;
    if (i === 89) throw Error('Disposable PostgreSQL did not start');
    await wait(500);
  }
  const base = 'postgres://postgres:' + password + '@' + address + '/';
  docker('exec', postgres, 'createdb', '-U', 'postgres', 'billing_security');
  run('test/unit/modules/purchases/infrastructure/persistence/PurchaseFulfillmentDao.test.ts',
    { TEST_POSTGRES_URL: base + 'billing_security' });
  run('test/integration/redis-rate-limits.test.ts', { INTEGRITY_REDIS_URL: 'redis://' + redis });
  run('test/integration/billing-process.acceptance.test.ts', {
    INTEGRITY_DATABASE_URL: base + db, INTEGRITY_RATE_LIMIT_STORAGE: 'postgres', BILLING_RUN_PROCESS_ACCEPTANCE: 'true'
  });
} finally {
  if (containers.length) docker('stop', '-t', '5', ...containers);
}
