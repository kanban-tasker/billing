import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { runDemoChecks } from '../examples/notes/ready.mjs';

const client = { clientId: 'fixture', secret: 'synthetic', scope: 'test' };

function temporaryFolder(t) {
  const folder = mkdtempSync(join(tmpdir(), 'billing-readiness-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return { folder, destination: pathToFileURL(folder), file: join(folder, 'boards.json') };
}

test('the client file appears only after the final check succeeds, with no partial or temporary files', async t => {
  const { folder, destination, file } = temporaryFolder(t);
  const gate = Promise.withResolvers();
  const pending = runDemoChecks(() => gate.promise, destination);
  assert.equal(existsSync(file), false);
  gate.resolve(client);
  await pending;
  assert.deepEqual(readdirSync(folder), ['boards.json']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), client);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('a failed check leaves no handoff and concurrent starts cannot overwrite one another', async t => {
  const { folder, destination, file } = temporaryFolder(t);
  await assert.rejects(runDemoChecks(async () => { throw Error('fixture failed'); }, destination), /fixture failed/);
  assert.deepEqual(readdirSync(folder), []);
  const attempts = await Promise.allSettled([
    runDemoChecks(async () => client, destination),
    runDemoChecks(async () => ({ ...client, clientId: 'other' }), destination)
  ]);
  assert.equal(attempts[0].status, 'fulfilled');
  assert.equal(attempts[1].reason.code, 'EEXIST');
  assert.deepEqual(readdirSync(folder), ['boards.json']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), client);
});

test('the ordinary demo runs checks without publishing a client', async () => {
  let checked = 0;
  await runDemoChecks(async () => { checked++; return client; });
  assert.equal(checked, 1);
});
