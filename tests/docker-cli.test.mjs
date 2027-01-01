import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dockerCli, localDocker } from '../apps/api/test/integration/fixtures/docker-cli.ts';

const name = process.platform === 'win32' ? 'docker.exe' : 'docker';
const explicit = resolve('custom installation', name);

test('the disposable runner rejects positional arguments before selecting a Docker engine', () => {
  const script = fileURLToPath(new URL('./disposable-integrity.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, name], {
    env: { ...process.env, BILLING_TEST_DOCKER_CLI: 'invalid' },
    encoding: 'utf8',
    timeout: 10000
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /does not accept command-line arguments/);
});

test('custom Docker installations require an absolute executable path', () => {
  assert.equal(dockerCli(explicit), explicit);
  for (const value of [name, './' + name, resolve('other'), explicit + '/'])
    assert.throws(() => dockerCli(value), /absolute path/);
  if (process.platform === 'win32') {
    const mixedCase = 'C:/Tools With Spaces/Docker.EXE';
    assert.equal(dockerCli(mixedCase), mixedCase);
    for (const value of ['/tools/docker.exe', '\\tools\\docker.exe', 'C:docker.exe', explicit + '\\'])
      assert.throws(() => dockerCli(value), /absolute path/);
  }
});

test('the initial local Docker endpoint survives context and environment changes through cleanup', () => {
  for (const host of [
    'unix:///var/run/docker.sock', 'unix:///run/user/1000/docker.sock',
    'unix:///Users/Local User/.colima/default/docker.sock', 'unix:///Users/alex/.lima/docker/sock/docker.sock',
    'npipe:////./pipe/docker_engine', 'npipe:////./pipe/dockerDesktopLinuxEngine'
  ]) {
    const env = { DOCKER_CONTEXT: 'local' };
    let current = host;
    let inspections = 0;
    const cli = localDocker(explicit, env, executable => {
      inspections++;
      assert.equal(executable, explicit);
      return current;
    });
    current = 'ssh://remote.example.test';
    env.DOCKER_CONTEXT = 'other';
    env.DOCKER_HOST = current;
    assert.equal(cli.executable, explicit);
    assert.equal(cli.env.DOCKER_CONTEXT, undefined);
    assert.equal(cli.env.DOCKER_HOST, undefined);
    for (const command of ['run', 'port', 'exec', 'stop', 'create', 'start', 'restart', 'rm']) {
      assert.deepEqual(cli.args(command, 'fixture'), ['--host', host, command, 'fixture']);
    }
    assert.equal(inspections, 1);
  }
});

test('network contexts and ambiguous endpoints fail before container creation', () => {
  for (const host of [
    '', 'tcp://127.0.0.1:2375', 'ssh://remote.example.test', 'https://remote.example.test',
    'unix://other/socket', 'unix:////server/share/docker.sock', 'npipe:////server/pipe/docker_engine',
    'unix:///tmp/docker.sock\nssh://other'
  ]) {
    assert.throws(() => localDocker(explicit, {}, () => host), /local Docker/);
  }
  const unexpected = () => assert.fail('An explicit host must be checked without inspecting another context');
  assert.throws(() => localDocker(explicit, { DOCKER_HOST: 'tcp://remote.example.test' }, unexpected), /local Docker/);
  const host = 'unix:///run/user/501/docker.sock';
  assert.throws(() => localDocker(explicit, { DOCKER_HOST: host, DOCKER_CONTEXT: 'other' }, unexpected), /DOCKER_CONTEXT/);
  const cli = localDocker(explicit, { DOCKER_HOST: host }, unexpected);
  assert.deepEqual(cli.args('exec', 'container', 'pg_isready'), ['--host', host, 'exec', 'container', 'pg_isready']);
});
