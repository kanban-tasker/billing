import { expect } from 'chai';
import sinon from 'sinon';
import { AzureMigrationSecret } from '../../../src/hosting/AzureMigrationSecret.js';
import { AzureMigrationFailure } from '../../../src/hosting/AzureMigrationFailure.js';

describe('AzureMigrationSecret', () => {
  describe('read', () => {
    it('uses the managed identity token, bounds the request and does not follow redirects', async () => {
      const getToken = sinon.stub().resolves({ token: 'fixture-token', expiresOnTimestamp: Date.now() + 60_000 });
      const request = sinon.stub().resolves(new Response(JSON.stringify({ value: 'fixture-connection' })));
      const reader = new AzureMigrationSecret({ getToken }, request as typeof fetch);

      expect(await reader.read('https://fixture.vault.azure.net/secrets/migrator')).to.equal('fixture-connection');
      expect(getToken.firstCall.args[0]).to.equal('https://vault.azure.net/.default');
      expect(request.firstCall.args[1].redirect).to.equal('error');
      expect(request.firstCall.args[1].signal).to.be.instanceOf(AbortSignal);
      expect(request.firstCall.args[1].headers.authorization).to.equal('Bearer fixture-token');
      expect(request.firstCall.args[1].signal).to.equal(getToken.firstCall.args[1].abortSignal);
      expect(getToken.calledOnce && request.calledOnce).to.equal(true);
    });

    it('rejects untrusted secret destinations before obtaining a token', async () => {
      const getToken = sinon.stub();
      const reader = new AzureMigrationSecret({ getToken });
      for (const uri of ['http://fixture.vault.azure.net/secrets/x', 'https://evil.example/secrets/x',
        'https://fixture.vault.azure.net/keys/x', 'https://fixture.vault.azure.net/secrets/x?redirect=1',
        'https://fixture.vault.azure.net:8443/secrets/x']) {
        expect((await Promise.allSettled([reader.read(uri)]))[0]?.status).to.equal('rejected');
      }
      expect(getToken.called).to.equal(false);
    });

    it('sanitizes identity, transport, service and malformed payload failures', async () => {
      const getToken = sinon.stub().resolves({ token: 'fixture-token', expiresOnTimestamp: Date.now() + 60_000 });
      const request = sinon.stub();
      const reader = new AzureMigrationSecret({ getToken }, request as typeof fetch, async () => undefined);
      for (const response of [new Response('private-response', { status: 403 }),
        new Response(JSON.stringify({ value: '' })), new Response(JSON.stringify({ value: 'x'.repeat(16_385) }))]) {
        request.resolves(response);
        const result = (await Promise.allSettled([reader.read('https://fixture.vault.azure.net/secrets/x')]))[0];
        expect(result?.status).to.equal('rejected');
        if (result?.status === 'rejected') expect((result.reason as Error).message).to.equal('Unable to obtain the private migration credential.');
      }
      request.rejects(new Error('sensitive-fixture'));
      expect((await Promise.allSettled([reader.read('https://fixture.vault.azure.net/secrets/x')]))[0]?.status).to.equal('rejected');

      getToken.rejects(new Error('sensitive-identity-fixture'));
      const identityFailure = (await Promise.allSettled([reader.read('https://fixture.vault.azure.net/secrets/x')]))[0];
      expect(identityFailure?.status).to.equal('rejected');
      if (identityFailure?.status === 'rejected') {
        expect((identityFailure.reason as Error).message).to.equal('Unable to obtain the private migration credential.');
      }
    });

    it('classifies invalid destinations without obtaining a token or exposing the input', async () => {
      const getToken = sinon.stub();
      const request = sinon.stub();
      const reader = new AzureMigrationSecret({ getToken }, request as typeof fetch);

      for (const uri of ['private-invalid-uri', 'https://foreign.example/secrets/private-name']) {
        await expectFailure(reader, 'invalid-uri', uri);
      }

      expect(getToken.called || request.called).to.equal(false);
    });

    it('classifies identity failures and missing tokens without inspecting SDK error properties', async () => {
      const getToken = sinon.stub();
      const request = sinon.stub();
      const reader = new AzureMigrationSecret({ getToken }, request as typeof fetch, async () => undefined);
      const inspect = sinon.stub().throws(new Error('private-identity-detail'));
      const hostile = new Proxy({}, { get: inspect, getOwnPropertyDescriptor: inspect });
      getToken.callsFake(async () => { throw hostile; });

      await expectFailure(reader, 'identity-token');
      getToken.resolves(null);
      await expectFailure(reader, 'identity-token');

      expect(inspect.called || request.called).to.equal(false);
      expect(getToken.callCount).to.equal(6);
    });

    it('retries only completed identity reads sequentially within the original signal', async () => {
      const getToken = sinon.stub();
      getToken.onFirstCall().rejects(new Error('private fixture'));
      getToken.onSecondCall().resolves({ token: 'fixture-token' });
      const delay = sinon.stub().resolves();
      const request = sinon.stub().resolves(new Response('{"value":"fixture-connection"}'));
      const reader = new AzureMigrationSecret({ getToken }, request as typeof fetch, delay);
      expect(await reader.read('https://fixture.vault.azure.net/secrets/x')).to.equal('fixture-connection');
      expect(getToken.callCount).to.equal(2);
      expect(delay.calledOnceWithExactly(1000, getToken.firstCall.args[1].abortSignal)).to.equal(true);
      expect(getToken.secondCall.args[1].abortSignal).to.equal(getToken.firstCall.args[1].abortSignal);
      expect(request.calledOnce).to.equal(true);
    });

    it('bounds an SDK that ignores cancellation and never uses its late token', async () => {
      const controller = new AbortController();
      const timeout = sinon.stub(AbortSignal, 'timeout').returns(controller.signal);
      let finish: (value: { token: string; expiresOnTimestamp: number }) => void = () => undefined;
      const getToken = sinon.stub().returns(new Promise(resolve => { finish = resolve; }));
      const request = sinon.stub();
      const delay = sinon.stub().resolves();
      try {
        const reader = new AzureMigrationSecret({ getToken }, request as typeof fetch, delay);
        const check = expectFailure(reader, 'identity-timeout');
        controller.abort();
        await check;
        finish({ token: 'late-private-token', expiresOnTimestamp: Date.now() + 60_000 });
        await new Promise(resolve => setImmediate(resolve));
        expect(request.called || delay.called).to.equal(false);
        expect(getToken.calledOnce).to.equal(true);
      } finally { timeout.restore(); }
    });

    for (const [status, reason] of [[401, 'vault-unauthorized'], [403, 'vault-forbidden'],
      [404, 'vault-not-found'], [429, 'vault-throttled'], [500, 'vault-server'],
      [503, 'vault-server'], [302, 'vault-http'], [418, 'vault-http']] as const) {
      it(`classifies Vault HTTP ${status} without reading its private body or retrying`, async () => {
        const getToken = sinon.stub().resolves({ token: 'fixture-token' });
        const response = new Response('private-vault-body', { status });
        const json = sinon.stub(response, 'json').throws(new Error('private-body-read'));
        const text = sinon.stub(response, 'text').throws(new Error('private-body-read'));
        const request = sinon.stub().resolves(response);
        const reader = new AzureMigrationSecret({ getToken }, request as typeof fetch);

        await expectFailure(reader, reason);

        expect(json.called || text.called).to.equal(false);
        expect(getToken.calledOnce && request.calledOnce).to.equal(true);
      });
    }

    it('distinguishes fetch and body transport failure from invalid JSON or credential payload', async () => {
      const getToken = sinon.stub().resolves({ token: 'fixture-token' });
      const request = sinon.stub().rejects(new Error('private-network-detail'));
      const reader = new AzureMigrationSecret({ getToken }, request as typeof fetch);

      await expectFailure(reader, 'vault-transport');
      const response = new Response();
      sinon.stub(response, 'text').rejects(new TypeError('private-body-transport'));
      request.resolves(response);
      await expectFailure(reader, 'vault-transport');

      for (const body of ['not-json-private-body', '{}', '{"value":""}', '{"value":17}',
        JSON.stringify({ value: 'x'.repeat(16_385) })]) {
        request.resolves(new Response(body));
        await expectFailure(reader, 'vault-payload');
      }
    });

    for (const phase of ['identity', 'fetch', 'body'] as const) {
      it(`classifies the original deadline during ${phase} without resetting or retrying it`, async () => {
        const controller = new AbortController();
        const timeout = sinon.stub(AbortSignal, 'timeout').returns(controller.signal);
        const rejectAfterDeadline = async () => {
          controller.abort();
          throw new Error('private-late-failure');
        };
        const getToken = sinon.stub().resolves({ token: 'fixture-token' });
        const response = new Response();
        const request = sinon.stub().resolves(response);

        if (phase === 'identity') getToken.callsFake(rejectAfterDeadline);
        if (phase === 'fetch') request.callsFake(rejectAfterDeadline);
        if (phase === 'body') sinon.stub(response, 'text').callsFake(rejectAfterDeadline);

        try {
          const reader = new AzureMigrationSecret({ getToken }, request as typeof fetch);
          await expectFailure(reader, phase === 'identity' ? 'identity-timeout' : 'vault-timeout');

          expect(timeout.calledOnceWithExactly(30_000)).to.equal(true);
          expect(getToken.calledOnce).to.equal(true);
          expect(request.callCount).to.equal(phase === 'identity' ? 0 : 1);
          expect(getToken.firstCall.args[1].abortSignal).to.equal(controller.signal);
        } finally {
          timeout.restore();
        }
      });
    }
  });
});

async function expectFailure(reader: AzureMigrationSecret, reason: string,
  uri = 'https://fixture.vault.azure.net/secrets/migrator'): Promise<void> {
  const [result] = await Promise.allSettled([reader.read(uri)]);
  expect(result?.status).to.equal('rejected');

  if (result?.status === 'rejected') {
    const error: unknown = result.reason;
    expect((error as Error).message).to.equal('Unable to obtain the private migration credential.');
    expect(AzureMigrationFailure.metadata('read-credential', error))
      .to.deep.equal({ stage: 'read-credential', credentialFailureReason: reason });
    expect(JSON.stringify(error)).to.equal('{}');
    expect((error as Error).cause).to.equal(undefined);
  }
}
