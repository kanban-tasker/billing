import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

test('the installed Google auth transport patch retains the upstream license and records the change', async () => {
  const api = createRequire(new URL('../apps/api/package.json', import.meta.url));
  const src = dirname(api.resolve('google-auth-library'));
  const contents = await readFile(join(src, 'auth', 'baseexternalclient.js'), 'utf8');
  const header = contents.split('Object.defineProperty', 1)[0];
  assert.match(header, /Copyright 2021 Google LLC/);
  assert.match(header, /Apache License, Version 2\.0/);
  assert.match(header, /Modified by Billing .* STS client/);
  assert.match(contents, /new sts\.StsCredentials\(\{[^}]*transporter: this\.transporter,/);
});
