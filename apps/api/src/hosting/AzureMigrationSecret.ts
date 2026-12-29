import type { ManagedIdentityCredential } from '@azure/identity';
import { setTimeout as pause } from 'node:timers/promises';

export type AzureMigrationCredentialFailureReason = 'invalid-uri' | 'identity-token' | 'identity-timeout' |
  'vault-unauthorized' | 'vault-forbidden' | 'vault-not-found' | 'vault-throttled' | 'vault-server' |
  'vault-http' | 'vault-timeout' | 'vault-transport' | 'vault-payload';

const failureReasons = new WeakMap<object, AzureMigrationCredentialFailureReason>();

/** Deployment-only secret reader; never used by API/worker composition. */
export class AzureMigrationSecret {
  constructor(private readonly credential: Pick<ManagedIdentityCredential, 'getToken'>,
    private readonly request: typeof fetch = fetch,
    private readonly delay = (milliseconds: number, signal: AbortSignal) => pause(milliseconds, undefined, { signal })) {}

  async read(secretUri: string): Promise<string> {
    const uri = this.validateUri(secretUri);
    const signal = AbortSignal.timeout(30_000);
    const token = await this.readToken(signal);

    uri.searchParams.set('api-version', '7.4');
    const response = await this.readResponse(uri, token, signal);
    if (!response.ok) throw this.failure(this.httpFailureReason(response.status));

    return this.readValue(response, signal);
  }

  static failureReason(error: unknown): AzureMigrationCredentialFailureReason | undefined {
    // Identity is the brand: never read properties from SDK or caller-supplied errors.
    return typeof error === 'object' && error !== null ? failureReasons.get(error) : undefined;
  }

  private validateUri(secretUri: string): URL {
    try {
      const uri = new URL(secretUri);
      if (uri.protocol !== 'https:' || !/^[a-z0-9-]+\.vault\.azure\.net$/.test(uri.hostname) ||
          !/^\/secrets\/[a-zA-Z0-9-]+(?:\/[a-fA-F0-9]{32})?\/?$/.test(uri.pathname) ||
          uri.username || uri.password || uri.port || uri.search || uri.hash) {
        throw this.failure('invalid-uri');
      }

      return uri;
    } catch {
      throw this.failure('invalid-uri');
    }
  }

  private async readToken(signal: AbortSignal): Promise<string> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // SDK/MSAL does not always forward abortSignal to its HTTP calls. Race
        // the read itself; a late result must never reach Key Vault or the DB.
        const token = await this.withIdentityDeadline(signal);
        if (!token?.token) throw this.failure('identity-token');
        return token.token;
      } catch {
        if (signal.aborted) throw this.failure('identity-timeout');
        if (attempt === 2) throw this.failure('identity-token');
        try { await this.delay(1000 * (attempt + 1), signal); }
        catch { throw this.failure(signal.aborted ? 'identity-timeout' : 'identity-token'); }
      }
    }
    throw this.failure('identity-token');
  }

  private async withIdentityDeadline(signal: AbortSignal) {
    signal.throwIfAborted();
    let onAbort: () => void = () => undefined;
    const deadline = new Promise<never>((_, reject) => {
      onAbort = () => reject(this.failure('identity-timeout'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const token = await Promise.race([
        this.credential.getToken('https://vault.azure.net/.default', { abortSignal: signal }), deadline
      ]);
      signal.throwIfAborted();
      return token;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private async readResponse(uri: URL, token: string, signal: AbortSignal): Promise<Response> {
    try {
      return await this.request(uri, {
        headers: { authorization: `Bearer ${token}` },
        signal,
        redirect: 'error'
      });
    } catch {
      throw this.failure(signal.aborted ? 'vault-timeout' : 'vault-transport');
    }
  }

  private async readValue(response: Response, signal: AbortSignal): Promise<string> {
    // Separate body transport from JSON parsing without inspecting private exceptions.
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw this.failure(signal.aborted ? 'vault-timeout' : 'vault-transport');
    }

    try {
      const body: unknown = JSON.parse(text);
      const value = body && typeof body === 'object' && 'value' in body ? body.value : undefined;
      if (typeof value !== 'string' || value.length === 0 || value.length > 16_384) {
        throw this.failure('vault-payload');
      }

      return value;
    } catch {
      throw this.failure('vault-payload');
    }
  }

  private httpFailureReason(status: number): AzureMigrationCredentialFailureReason {
    switch (status) {
      case 401: return 'vault-unauthorized';
      case 403: return 'vault-forbidden';
      case 404: return 'vault-not-found';
      case 429: return 'vault-throttled';
      default: return status >= 500 && status <= 599 ? 'vault-server' : 'vault-http';
    }
  }

  private failure(reason: AzureMigrationCredentialFailureReason): Error {
    const error = new Error('Unable to obtain the private migration credential.');
    failureReasons.set(error, reason);
    return error;
  }
}
