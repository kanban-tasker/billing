import {
  GoogleAuth,
  IdentityPoolClient,
  gaxios,
  type SubjectTokenSupplier
} from 'google-auth-library';

const ANDROID_PUBLISHER_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const AZURE_MANAGED_IDENTITY_API_VERSION = '2019-08-01';
const GOOGLE_STS_HOST = 'sts.googleapis.com';
const GOOGLE_IAM_CREDENTIALS_HOST = 'iamcredentials.googleapis.com';
const AUTHENTICATION_TIMEOUT_MS = 10000;

export interface GooglePlayAccessTokenProvider {
  getAccessToken(): Promise<string | null | undefined>;
}

interface ExternalAccountConfiguration {
  audience: string;
  subjectTokenType: string;
  tokenUrl: string;
  serviceAccountImpersonationUrl: string;
  azureResource: string;
}

interface AzureTokenResponse {
  access_token?: unknown;
}

type Environment = Readonly<Record<string, string | undefined>>;
type Fetch = typeof fetch;

export function createGooglePlayAccessTokenProvider(
  environment: Environment = process.env,
  fetchImpl: Fetch = fetch,
  timeoutMs: number = AUTHENTICATION_TIMEOUT_MS,
  transporter: gaxios.Gaxios = new gaxios.Gaxios()
): GooglePlayAccessTokenProvider {
  const identityEndpoint = environment.IDENTITY_ENDPOINT;
  const identityHeader = environment.IDENTITY_HEADER;

  if (!identityEndpoint && !identityHeader) {
    return new GoogleAuth({ scopes: [ANDROID_PUBLISHER_SCOPE] });
  }
  if (!identityEndpoint || !identityHeader) {
    throw new Error('Azure App Service managed identity configuration is incomplete.');
  }

  const externalAccount = parseExternalAccountConfiguration(
    environment.GOOGLE_EXTERNAL_ACCOUNT_CONFIG_JSON
  );
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Google authentication timeout must be a positive integer.');
  }
  const deadline = new AuthenticationDeadline(timeoutMs);
  const subjectTokenSupplier = new AzureAppServiceSubjectTokenSupplier(
    identityEndpoint,
    identityHeader,
    externalAccount.azureResource,
    fetchImpl,
    () => deadline.signal
  );
  // The version-pinned SDK patch also passes this transporter to its STS helper.
  transporter.interceptors.request.add({
    async resolved(options) {
      return { ...options, signal: deadline.signal, retry: false, retryConfig: { retry: 0 } };
    }
  });
  const identityPoolClient = new IdentityPoolClient({
    transporter,
    type: 'external_account',
    audience: externalAccount.audience,
    subject_token_type: externalAccount.subjectTokenType,
    token_url: externalAccount.tokenUrl,
    service_account_impersonation_url: externalAccount.serviceAccountImpersonationUrl,
    scopes: [ANDROID_PUBLISHER_SCOPE],
    subject_token_supplier: subjectTokenSupplier
  });

  return {
    getAccessToken(): Promise<string | null | undefined> {
      return deadline.run(async () => (await identityPoolClient.getAccessToken()).token);
    }
  };
}

/** One abortable budget shared by identity, STS and impersonation, including response bodies. */
class AuthenticationDeadline {
  private controller: AbortController | undefined;
  private pending: Promise<string | null | undefined> | undefined;

  constructor(private readonly timeoutMs: number) {}

  get signal(): AbortSignal {
    if (!this.controller) throw new Error('Google authentication request has no active deadline.');
    return this.controller.signal;
  }

  run(request: () => Promise<string | null | undefined>): Promise<string | null | undefined> {
    if (this.pending) return this.pending;
    const controller = new AbortController();
    this.controller = controller;
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    this.pending = Promise.resolve().then(request).finally(() => {
      clearTimeout(timer);
      this.pending = undefined;
      this.controller = undefined;
    });
    return this.pending;
  }
}

export class AzureAppServiceSubjectTokenSupplier implements SubjectTokenSupplier {
  constructor(
    private readonly identityEndpoint: string,
    private readonly identityHeader: string,
    private readonly resource: string,
    private readonly fetchImpl: Fetch = fetch,
    private readonly getSignal: () => AbortSignal = () => AbortSignal.timeout(AUTHENTICATION_TIMEOUT_MS)
  ) {}

  async getSubjectToken(): Promise<string> {
    const endpoint = managedIdentityEndpoint(this.identityEndpoint, this.resource);
    const response = await this.fetchImpl(endpoint, {
      method: 'GET',
      headers: { 'X-IDENTITY-HEADER': this.identityHeader },
      signal: this.getSignal()
    });
    if (!response.ok) {
      throw new Error('Azure App Service managed identity could not issue a subject token.');
    }

    const body = await response.json() as AzureTokenResponse;
    if (typeof body.access_token !== 'string' || !body.access_token) {
      throw new Error('Azure App Service managed identity returned an invalid subject token response.');
    }
    return body.access_token;
  }
}

function parseExternalAccountConfiguration(raw: string | undefined): ExternalAccountConfiguration {
  if (!raw) throw new Error('Google external-account configuration is unavailable.');

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('Google external-account configuration is invalid.');
  }
  if (!isRecord(value)) throw new Error('Google external-account configuration is invalid.');

  const audience = requiredString(value.audience);
  const subjectTokenType = requiredString(value.subject_token_type);
  const tokenUrl = requiredHttpsGoogleUrl(value.token_url, GOOGLE_STS_HOST);
  const serviceAccountImpersonationUrl = requiredHttpsGoogleUrl(
    value.service_account_impersonation_url,
    GOOGLE_IAM_CREDENTIALS_HOST
  );
  const credentialSource = isRecord(value.credential_source) ? value.credential_source : null;
  const generatedCredentialUrl = requiredUrl(credentialSource?.url);
  const azureResource = generatedCredentialUrl.searchParams.get('resource');
  if (!azureResource) throw new Error('Google external-account configuration has no Azure resource.');

  return {
    audience,
    subjectTokenType,
    tokenUrl,
    serviceAccountImpersonationUrl,
    azureResource
  };
}

function managedIdentityEndpoint(identityEndpoint: string, resource: string): URL {
  const endpoint = requiredUrl(identityEndpoint);
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    throw new Error('Azure App Service managed identity endpoint is invalid.');
  }
  endpoint.searchParams.set('api-version', AZURE_MANAGED_IDENTITY_API_VERSION);
  endpoint.searchParams.set('resource', resource);
  return endpoint;
}

function requiredHttpsGoogleUrl(value: unknown, expectedHost: string): string {
  const url = requiredUrl(value);
  if (url.protocol !== 'https:' || url.hostname !== expectedHost) {
    throw new Error('Google external-account configuration contains an untrusted endpoint.');
  }
  return url.toString();
}

function requiredUrl(value: unknown): URL {
  const text = requiredString(value);
  try {
    return new URL(text);
  } catch {
    throw new Error('External-account endpoint is invalid.');
  }
}

function requiredString(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('Google external-account configuration is incomplete.');
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
