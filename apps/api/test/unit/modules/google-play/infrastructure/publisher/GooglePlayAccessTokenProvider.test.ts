import { expect } from 'chai';
import sinon from 'sinon';
import { gaxios } from 'google-auth-library';
import {
  AzureAppServiceSubjectTokenSupplier,
  createGooglePlayAccessTokenProvider
} from '../../../../../../src/modules/google-play/infrastructure/publisher/GooglePlayAccessTokenProvider.js';

describe('GooglePlayAccessTokenProvider', () => {
  beforeEach(() => {
    const originalRequest = gaxios.Gaxios.prototype.request;
    sinon.stub(gaxios.Gaxios.prototype, 'request').callsFake(function (this: gaxios.Gaxios, options) {
      if (!this.defaults.fetchImplementation) throw new Error('Unexpected unmocked auth transport.');
      return originalRequest.call(this, options);
    });
  });
  afterEach(() => sinon.restore());

  describe('AzureAppServiceSubjectTokenSupplier', () => {
    it('uses the App Service managed-identity endpoint and rotating identity header', async () => {
      const fetchStub = sinon.stub().resolves(new Response(JSON.stringify({
        access_token: 'short-lived-entra-token'
      }), { status: 200 }));
      const supplier = new AzureAppServiceSubjectTokenSupplier(
        'http://127.0.0.1:41741/msi/token',
        'rotating-platform-header',
        'api://staging-google-federation',
        fetchStub
      );

      const token = await supplier.getSubjectToken();

      expect(token).to.equal('short-lived-entra-token');
      const requestUrl = new URL(String(fetchStub.firstCall.args[0]));
      expect(requestUrl.origin + requestUrl.pathname).to.equal('http://127.0.0.1:41741/msi/token');
      expect(requestUrl.searchParams.get('api-version')).to.equal('2019-08-01');
      expect(requestUrl.searchParams.get('resource')).to.equal('api://staging-google-federation');
      expect(fetchStub.firstCall.args[1]?.headers).to.deep.equal({
        'X-IDENTITY-HEADER': 'rotating-platform-header'
      });
    });

    it('does not expose the managed-identity response when token retrieval fails', async () => {
      const supplier = new AzureAppServiceSubjectTokenSupplier(
        'http://127.0.0.1:41741/msi/token',
        'rotating-platform-header',
        'api://staging-google-federation',
        sinon.stub().resolves(new Response('sensitive platform response', { status: 500 }))
      );

      let thrown: unknown;
      try {
        await supplier.getSubjectToken();
      } catch (error) {
        thrown = error;
      }

      expect(String((thrown as Error).message)).to.equal(
        'Azure App Service managed identity could not issue a subject token.'
      );
      expect(String((thrown as Error).message)).not.to.contain('sensitive platform response');
    });
  });

  describe('createGooglePlayAccessTokenProvider', () => {
    it('fails closed when App Service exposes only part of its managed-identity environment', () => {
      expect(() => createGooglePlayAccessTokenProvider({
        IDENTITY_ENDPOINT: 'http://127.0.0.1:41741/msi/token'
      })).to.throw('Azure App Service managed identity configuration is incomplete.');
    });

    it('rejects non-Google token exchange endpoints', () => {
      const externalAccount = configuration();
      externalAccount.token_url = 'https://example.test/v1/token';

      expect(() => createGooglePlayAccessTokenProvider({
        IDENTITY_ENDPOINT: 'http://127.0.0.1:41741/msi/token',
        IDENTITY_HEADER: 'rotating-platform-header',
        GOOGLE_EXTERNAL_ACCOUNT_CONFIG_JSON: JSON.stringify(externalAccount)
      })).to.throw('Google external-account configuration contains an untrusted endpoint.');
    });

    it('constructs the keyless App Service federation provider from generated metadata', () => {
      expect(() => createGooglePlayAccessTokenProvider({
        IDENTITY_ENDPOINT: 'http://127.0.0.1:41741/msi/token',
        IDENTITY_HEADER: 'rotating-platform-header',
        GOOGLE_EXTERNAL_ACCOUNT_CONFIG_JSON: JSON.stringify(configuration())
      })).not.to.throw();
    });

    it('uses the configured transport for STS and impersonation and caches the resulting token', async () => {
      const requests: string[] = [];
      const signals: AbortSignal[] = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const host = new URL(String(input)).hostname;
        requests.push(host);
        signals.push(init!.signal!);
        return authResponse(host);
      };
      const provider = testProvider(fetchImpl);

      expect(await provider.getAccessToken()).to.equal('publisher-access-token');
      expect(await provider.getAccessToken()).to.equal('publisher-access-token');
      expect(requests).to.deep.equal(['127.0.0.1', 'sts.googleapis.com', 'iamcredentials.googleapis.com']);
      expect(new Set(signals).size).to.equal(1);
      expect(signals[0]!.aborted).to.equal(false);
    });

    for (const stalledHost of ['127.0.0.1', 'sts.googleapis.com', 'iamcredentials.googleapis.com']) {
      it(`aborts stalled ${stalledHost}, coalesces callers, and permits a fresh retry`, async () => {
        let stall = true;
        let aborts = 0;
        let stalledRequests = 0;
        const fetchImpl: typeof fetch = async (input, init) => {
          const host = new URL(String(input)).hostname;
          if (host !== stalledHost || !stall) return authResponse(host);
          stalledRequests++;
          return new Promise<Response>((_resolve, reject) => {
            const signal = init!.signal!;
            const abort = () => { aborts++; reject(signal.reason); };
            if (signal.aborted) abort();
            else signal.addEventListener('abort', abort, { once: true });
          });
        };
        const provider = testProvider(fetchImpl, 30);
        const first = provider.getAccessToken();
        const second = provider.getAccessToken();
        expect(second).to.equal(first);
        const results = await Promise.allSettled([first, second]);
        expect(results.map(result => result.status)).to.deep.equal(['rejected', 'rejected']);
        expect(aborts).to.equal(1);
        expect(stalledRequests).to.equal(1);

        stall = false;
        expect(await provider.getAccessToken()).to.equal('publisher-access-token');
      });
    }

    it('keeps one shared budget across successive federation stages', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      let exchangeSignal: AbortSignal | undefined;
      const fetchImpl: typeof fetch = async (input, init) => {
        const host = new URL(String(input)).hostname;
        if (host === '127.0.0.1') {
          await new Promise(resolve => setTimeout(resolve, 80));
          return authResponse(host);
        }
        exchangeSignal = init!.signal!;
        return new Promise<Response>((_resolve, reject) => {
          exchangeSignal!.addEventListener('abort', () => reject(exchangeSignal!.reason), { once: true });
        });
      };
      const provider = testProvider(fetchImpl, 100);
      const result = Promise.allSettled([provider.getAccessToken()]);
      await clock.tickAsync(80);
      expect(exchangeSignal?.aborted).to.equal(false);
      await clock.tickAsync(20);
      expect(exchangeSignal?.aborted).to.equal(true);
      expect((await result)[0]!.status).to.equal('rejected');
    });

    for (const stalledHost of ['127.0.0.1', 'sts.googleapis.com', 'iamcredentials.googleapis.com']) {
      it(`aborts the ${stalledHost} response body, not only the initial request`, async () => {
        let aborted = false;
        const fetchImpl: typeof fetch = async (input, init) => {
          const host = new URL(String(input)).hostname;
          if (host !== stalledHost) return authResponse(host);
          const signal = init!.signal!;
          return new Response(new ReadableStream({
            start(controller) {
              signal.addEventListener('abort', () => {
                aborted = true;
                controller.error(signal.reason);
              }, { once: true });
            }
          }));
        };
        const provider = testProvider(fetchImpl, 30);
        expect((await Promise.allSettled([provider.getAccessToken()]))[0]!.status).to.equal('rejected');
        expect(aborted).to.equal(true);
      });
    }

    it('does not perform hidden SDK retries on a failed token exchange', async () => {
      let exchanges = 0;
      const fetchImpl: typeof fetch = async (input) => {
        const host = new URL(String(input)).hostname;
        if (host === 'sts.googleapis.com') {
          exchanges++;
          return new Response('{}', { status: 503 });
        }
        return authResponse(host);
      };
      const provider = testProvider(fetchImpl);
      expect((await Promise.allSettled([provider.getAccessToken()]))[0]!.status).to.equal('rejected');
      expect(exchanges).to.equal(1);
    });
  });
});

function testProvider(fetchImpl: typeof fetch, timeoutMs = 10000) {
  return createGooglePlayAccessTokenProvider(
    environment(), fetchImpl, timeoutMs, new gaxios.Gaxios({ fetchImplementation: fetchImpl })
  );
}

function environment(): Record<string, string> {
  return {
    IDENTITY_ENDPOINT: 'http://127.0.0.1:41741/msi/token',
    IDENTITY_HEADER: 'rotating-platform-header',
    GOOGLE_EXTERNAL_ACCOUNT_CONFIG_JSON: JSON.stringify(configuration())
  };
}

function authResponse(host: string): Response {
  const body = host === '127.0.0.1'
    ? { access_token: 'short-lived-entra-token' }
    : host === 'sts.googleapis.com'
      ? { access_token: 'sts-access-token', expires_in: 3600, token_type: 'Bearer' }
      : { accessToken: 'publisher-access-token', expireTime: new Date(Date.now() + 3600000).toISOString() };
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
}

function configuration(): Record<string, unknown> {
  return {
    type: 'external_account',
    audience: '//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/pool/providers/provider',
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    token_url: 'https://sts.googleapis.com/v1/token',
    service_account_impersonation_url:
      'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/runtime@example.iam.gserviceaccount.com:generateAccessToken',
    credential_source: {
      url: 'http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=api%3A%2F%2Fstaging-google-federation',
      headers: { Metadata: 'True' },
      format: { type: 'json', subject_token_field_name: 'access_token' }
    }
  };
}
