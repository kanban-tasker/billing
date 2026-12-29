export interface MetricsService {
  recordHttpRequest(input: { method: string; route: string; statusCode: number; durationMs: number }): void;
  recordOAuthTokenIssued(input: { issuer: string; productCode: string }): void;
  recordOAuthFailure(input: { reason: string }): void;
  recordEntitlementCheck(input: { productCode: string; featureCount: number }): void;
  recordCheckoutCreated(input: { productCode: string; provider: string; planCode: string }): void;
  recordPortalCreated(input: { productCode: string; provider: string }): void;
  recordWebhookEvent(input: { provider: string; eventType: string; status: 'processed' | 'failed' | 'ignored' | 'duplicate' }): void;
  recordProviderError(input: { provider: string; operation: string }): void;
}
