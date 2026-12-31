import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { dockerCli } from '../apps/api/test/integration/fixtures/docker-cli.ts';

test('custom Docker installations require an absolute executable path', () => {
  const name = process.platform === 'win32' ? 'docker.exe' : 'docker';
  const explicit = resolve('custom installation', name);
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
