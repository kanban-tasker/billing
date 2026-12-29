import { metrics } from '@opentelemetry/api';
import type { Counter, Histogram } from '@opentelemetry/api';
import { injectable } from 'inversify';
import type { MetricsService } from './MetricsService.js';
import { configService } from '../config.js';

@injectable()
export class BillingTelemetryMetricsService implements MetricsService {
  private readonly enabled = configService.getBoolean('telemetry.enabled');
  private readonly httpDuration: Histogram;
  private readonly oauthIssued: Counter;
  private readonly oauthFailures: Counter;
  private readonly entitlementChecks: Counter;
  private readonly checkoutCreated: Counter;
  private readonly portalCreated: Counter;
  private readonly webhookEvents: Counter;
  private readonly providerErrors: Counter;

  constructor() {
    const meter = metrics.getMeter(configService.getString('telemetry.serviceName'));
    this.httpDuration = meter.createHistogram('billing_http_request_duration_ms', {
      description: 'HTTP request duration in milliseconds'
    });
    this.oauthIssued = meter.createCounter('billing_oauth_tokens_issued_total');
    this.oauthFailures = meter.createCounter('billing_oauth_failures_total');
    this.entitlementChecks = meter.createCounter('billing_entitlement_checks_total');
    this.checkoutCreated = meter.createCounter('billing_checkout_sessions_created_total');
    this.portalCreated = meter.createCounter('billing_portal_sessions_created_total');
    this.webhookEvents = meter.createCounter('billing_webhook_events_total');
    this.providerErrors = meter.createCounter('billing_provider_errors_total');
  }

  recordHttpRequest(input: { method: string; route: string; statusCode: number; durationMs: number }): void {
    if (!this.enabled) return;
    this.httpDuration.record(input.durationMs, input);
  }

  recordOAuthTokenIssued(input: { issuer: string; productCode: string }): void {
    if (!this.enabled) return;
    this.oauthIssued.add(1, input);
  }

  recordOAuthFailure(input: { reason: string }): void {
    if (!this.enabled) return;
    this.oauthFailures.add(1, input);
  }

  recordEntitlementCheck(input: { productCode: string; featureCount: number }): void {
    if (!this.enabled) return;
    this.entitlementChecks.add(1, input);
  }

  recordCheckoutCreated(input: { productCode: string; provider: string; planCode: string }): void {
    if (!this.enabled) return;
    this.checkoutCreated.add(1, input);
  }

  recordPortalCreated(input: { productCode: string; provider: string }): void {
    if (!this.enabled) return;
    this.portalCreated.add(1, input);
  }

  recordWebhookEvent(input: { provider: string; eventType: string; status: 'processed' | 'failed' | 'ignored' | 'duplicate' }): void {
    if (!this.enabled) return;
    this.webhookEvents.add(1, input);
  }

  recordProviderError(input: { provider: string; operation: string }): void {
    if (!this.enabled) return;
    this.providerErrors.add(1, input);
  }
}
