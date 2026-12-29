import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { expect } from 'chai';

const require = createRequire(import.meta.url);
const redisRequire = createRequire(require.resolve('@redis/entraid'));
const execute = promisify(execFile);

// MSAL retains its first MI transport/source in process-wide state. Each case
// therefore runs in a fresh process, not by modifying MSAL internals or caches.
const compatibilityScript = String.raw`
  import assert from 'node:assert/strict';
  import { createRequire } from 'node:module';
  import { ManagedIdentityCredential, DefaultAzureCredential } from '@azure/identity';
  import { createHttpHeaders } from '@azure/core-rest-pipeline';
  import { EntraIdCredentialsProviderFactory } from '@redis/entraid';
  const require = createRequire(import.meta.url);
  const redisRequire = createRequire(require.resolve('@redis/entraid'));
  const mode = process.argv[1];
  const clientId = '11111111-2222-4333-8444-555555555555';
  const principalId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const scope = 'https://redis.azure.com/.default';
  const claims = Buffer.from(JSON.stringify({ oid: principalId })).toString('base64url');
  const accessToken = 'fixture.' + claims + '.unsigned';
  const requests = [];
  const httpClient = {
    async sendRequest(request) {
      requests.push(request);
      const url = new URL(request.url);
      assert.equal(url.origin, 'http://127.0.0.1:1');
      assert.equal(url.searchParams.get('client_id'), clientId);
      assert.equal(url.searchParams.get('resource'), 'https://redis.azure.com');
      assert.equal(request.headers.get('x-identity-header'), 'synthetic-identity-header');
      return {
        request,
        status: mode === 'rejection' ? 400 : 200,
        headers: createHttpHeaders({ 'content-type': 'application/json' }),
        bodyAsText: JSON.stringify(mode === 'rejection' ? { error: 'fixture_failure' } : {
          access_token: accessToken, client_id: clientId, token_type: 'Bearer',
          resource: 'https://redis.azure.com',
          expires_on: String(Math.floor(Date.now() / 1000) + 3600)
        })
      };
    }
  };
  const options = { clientId, httpClient, retryOptions: { maxRetries: 0 } };
  if (mode === 'redis-provider') {
    const credential = new DefaultAzureCredential({ ...options, managedIdentityClientId: clientId });
    const provider = EntraIdCredentialsProviderFactory.createForDefaultAzureCredential({
      credential, scopes: [scope], tokenManagerConfig: { expirationRefreshRatio: 0.75 }
    });
    const [credentials, subscription] = await provider.subscribe({
      onNext: () => undefined,
      onError: () => { throw new Error('Unexpected synthetic refresh failure'); }
    });
    try {
      assert.deepEqual(credentials, { username: principalId, password: accessToken });
      assert.equal(provider.hasActiveSubscriptions(), true);
    } finally {
      subscription.dispose();
    }
    assert.equal(provider.hasActiveSubscriptions(), false);
  } else {
    const Credential = mode === 'redis-identity'
      ? redisRequire('@azure/identity').ManagedIdentityCredential : ManagedIdentityCredential;
    const credential = new Credential(options);
    if (mode === 'rejection') {
      await assert.rejects(credential.getToken(scope));
    } else {
      const first = await credential.getToken(scope);
      const second = await credential.getToken(scope);
      assert.equal(first.token, accessToken);
      assert.equal(second.token, first.token);
      assert.ok(first.expiresOnTimestamp > Date.now());
    }
  }
  assert.equal(requests.length, 1);
  console.log('compatibility-ok');
`;

describe('Azure identity dependency compatibility', () => {
  it('uses patched MSAL through every installed Identity and Redis consumer', () => {
    const consumers = [require, redisRequire].map(loader => createRequire(loader.resolve('@azure/identity')));
    for (const consumer of [...consumers, redisRequire]) {
      const manifest = JSON.parse(readFileSync(consumer.resolve('@azure/msal-node/package.json'), 'utf8')) as { version: string };
      expect(manifest.version).to.equal('7.1.0');
    }
  });

  for (const mode of ['direct-identity', 'redis-identity', 'redis-provider', 'rejection']) {
    it(`preserves the real ${mode} contract without network access`, async function () {
      this.timeout(15_000);
      const result = await execute(process.execPath, ['--input-type=module', '-e', compatibilityScript, mode], {
        cwd: new URL('../../../../../', import.meta.url),
        timeout: 10_000,
        maxBuffer: 8192,
        env: {
          ...process.env,
          IDENTITY_ENDPOINT: 'http://127.0.0.1:1/metadata/identity/oauth2/token',
          IDENTITY_HEADER: 'synthetic-identity-header',
          AZURE_TOKEN_CREDENTIALS: 'prod',
          AZURE_TENANT_ID: '',
          AZURE_CLIENT_SECRET: '',
          AZURE_CLIENT_CERTIFICATE_PATH: '',
          AZURE_FEDERATED_TOKEN_FILE: ''
        }
      });
      expect(result.stdout.trim()).to.equal('compatibility-ok');
      expect(result.stderr).to.equal('');
    });
  }
});
