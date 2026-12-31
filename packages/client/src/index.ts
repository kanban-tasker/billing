import { ManagedIdentityCredential } from '@azure/identity';
import type {
  BillingStatusDto,
  AppleTransactionVerifyRequest,
  AppleTransactionVerifyResponse,
  CheckoutSessionRequest,
  CheckoutSessionResponse,
  EntitlementsDto,
  FinalizeCheckoutSessionRequest,
  FinalizeCheckoutSessionResponse,
  GooglePlayCatalogResponse,
  GooglePlayPurchaseContextRequest,
  GooglePlayPurchaseContextResponse,
  GooglePlayPurchaseVerifyRequest,
  GooglePlayPurchaseVerifyResponse,
  UsageCommitRequest,
  UsageCommitResponse,
  UsageQuoteRequest,
  UsageQuoteResponse,
  UsageReleaseRequest,
  UsageReserveRequest,
  UsageReserveResponse,
  UsageSummaryDto,
  PlanDto,
  PortalSessionRequest,
  PortalSessionResponse
} from '@billing/types';

export type BillingClientAuth =
  | {
      provider: 'local';
      tokenUrl: string;
      clientId: string;
      clientSecret: string;
      scope: string;
    }
  | {
      provider: 'entra';
      tenantId: string;
      clientId: string;
      clientSecret: string;
      scope: string;
    }
  | {
      provider: 'managed_identity';
      scope: string;
      clientId?: string;
    };

export interface BillingClientOptions {
  baseUrl: string;
  auth: BillingClientAuth;
  fetchImpl?: typeof fetch;
}

interface CachedToken {
  token: string;
  refreshAt: number;
}

export class BillingClient {
  private readonly baseUrl: string;
  private readonly auth: BillingClientAuth;
  private readonly fetchImpl: typeof fetch;
  private cachedToken: CachedToken | undefined;

  constructor(options: BillingClientOptions) {
    let end = options.baseUrl.length;
    while (end > 0 && options.baseUrl[end - 1] === '/') end--;
    this.baseUrl = options.baseUrl.slice(0, end);
    this.auth = options.auth;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async listPlans(): Promise<{ productCode: string; plans: PlanDto[] }> {
    return this.request('/internal/plans', { method: 'GET' });
  }

  async createCheckoutSession(input: CheckoutSessionRequest): Promise<CheckoutSessionResponse> {
    return this.request('/internal/checkout-session', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  }

  async finalizeCheckoutSession(input: FinalizeCheckoutSessionRequest): Promise<FinalizeCheckoutSessionResponse> {
    return this.request('/internal/checkout-session/finalize', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  }

  async verifyAppleTransaction(input: AppleTransactionVerifyRequest): Promise<AppleTransactionVerifyResponse> {
    return this.request('/internal/apple/transactions/verify', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  }

  async getGooglePlayCatalog(): Promise<GooglePlayCatalogResponse> {
    return this.request('/internal/google-play/catalog', { method: 'GET' });
  }

  async getGooglePlayPurchaseContext(input: GooglePlayPurchaseContextRequest): Promise<GooglePlayPurchaseContextResponse> {
    return this.request('/internal/google-play/purchase-context', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  }

  async verifyGooglePlayPurchase(input: GooglePlayPurchaseVerifyRequest): Promise<GooglePlayPurchaseVerifyResponse> {
    return this.request('/internal/google-play/purchases/verify', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  }

  async createPortalSession(input: PortalSessionRequest): Promise<PortalSessionResponse> {
    return this.request('/internal/portal-session', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  }

  async getBillingStatus(accountId: string): Promise<BillingStatusDto> {
    return this.request(`/internal/billing-status/${encodeURIComponent(accountId)}`, { method: 'GET' });
  }

  async getEntitlements(accountId: string): Promise<EntitlementsDto> {
    return this.request(`/internal/entitlements/${encodeURIComponent(accountId)}`, { method: 'GET' });
  }

  async quoteUsage(input: UsageQuoteRequest): Promise<UsageQuoteResponse> {
    return this.request('/internal/usage/quote', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  }

  async reserveUsage(input: UsageReserveRequest): Promise<UsageReserveResponse> {
    return this.request('/internal/usage/reserve', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  }

  async commitUsage(input: UsageCommitRequest): Promise<UsageCommitResponse> {
    return this.request('/internal/usage/commit', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  }

  async releaseUsage(input: UsageReleaseRequest): Promise<void> {
    return this.request('/internal/usage/release', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  }

  async getUsageSummary(accountId: string, meterCode?: string | undefined): Promise<UsageSummaryDto> {
    const query = meterCode ? `?meterCode=${encodeURIComponent(meterCode)}` : '';
    return this.request(`/internal/usage/summary/${encodeURIComponent(accountId)}${query}`, { method: 'GET' });
  }

  private async request<T>(path: string, init: RequestInit): Promise<T> {
    const token = await this.getAccessToken();
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        ...init.headers
      }
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Billing API ${response.status}: ${text}`);
    }

    if (response.status === 204) {
      return undefined as T;
    }
    return (await response.json()) as T;
  }

  private async getAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.cachedToken && this.cachedToken.refreshAt > now) {
      return this.cachedToken.token;
    }

    if (this.auth.provider === 'local') {
      const body = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.auth.clientId,
        client_secret: this.auth.clientSecret,
        scope: this.auth.scope
      });

      const response = await this.fetchImpl(this.auth.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body
      });

      if (!response.ok) {
        throw new Error(`Billing token request failed: ${response.status}`);
      }

      const payload = (await response.json()) as { access_token: string; expires_in: number };
      // Local lifetimes can be shorter than a minute. Allow at least one second for JWT timestamp rounding.
      const marginSeconds = Math.min(60, Math.max(1, payload.expires_in / 10));
      this.cachedToken = {
        token: payload.access_token,
        refreshAt: now + (payload.expires_in - marginSeconds) * 1000
      };
      return payload.access_token;
    }

    if (this.auth.provider === 'managed_identity') {
      const credential = new ManagedIdentityCredential(
        this.auth.clientId ? { clientId: this.auth.clientId } : undefined
      );
      const token = await credential.getToken(this.auth.scope);
      if (!token) throw new Error('Managed identity did not return a billing token.');
      this.cachedToken = { token: token.token, refreshAt: token.expiresOnTimestamp - 60_000 };
      return token.token;
    }

    const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(this.auth.tenantId)}/oauth2/v2.0/token`;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.auth.clientId,
      client_secret: this.auth.clientSecret,
      scope: this.auth.scope
    });

    const response = await this.fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body
    });

    if (!response.ok) {
      throw new Error(`Entra billing token request failed: ${response.status}`);
    }

    const payload = (await response.json()) as { access_token: string; expires_in: number };
    this.cachedToken = {
      token: payload.access_token,
      refreshAt: now + payload.expires_in * 1000 - 60_000
    };
    return payload.access_token;
  }
}
