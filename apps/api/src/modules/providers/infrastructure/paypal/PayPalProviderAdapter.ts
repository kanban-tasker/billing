import type {
  BillingProviderAdapter,
  CreateCheckoutSessionInput,
  CreateProviderCustomerInput,
  ProviderReconciliationSnapshot,
  ProviderCheckoutFinalizationResult,
  VerifiedProviderEvent
} from '@billing/core';
import { configService } from '../../../../config.js';
import { badRequest } from '../../../../http/errors.js';

type PayPalLink = { href: string; rel: string; method?: string };
type PayPalToken = { access_token: string; expires_in: number };
type PayPalOrder = { id: string; status?: string; links?: PayPalLink[] };
type PayPalSubscription = { id: string; status?: string; links?: PayPalLink[] };
type PayPalRefund = { id: string; status?: string; amount?: { currency_code?: string; value?: string } };
type PayPalCapture = { id?: string; status?: string; amount?: { currency_code?: string; value?: string } };

function centsToAmount(value: number): string {
  return (value / 100).toFixed(2);
}

function approvalUrl(links: PayPalLink[] | undefined): string | null {
  return links?.find((link) => link.rel === 'approve' || link.rel === 'payer-action')?.href ?? null;
}

export class PayPalProviderAdapter implements BillingProviderAdapter {
  readonly provider = 'paypal' as const;
  private readonly baseUrl = configService.getString('paypal.baseUrl');
  private token: { value: string; expiresAt: number } | null = null;

  async findOrCreateCustomer(input: CreateProviderCustomerInput): Promise<string> {
    return `paypal-account-${input.billingAccountId}`;
  }

  async createCheckoutSession(input: CreateCheckoutSessionInput) {
    if (input.mode === 'payment') {
      if (!input.unitAmount || input.unitAmount <= 0)
        badRequest('PayPal one-time checkout requires a positive unit amount.');
      const order = await this.request<PayPalOrder>('/v2/checkout/orders', {
        method: 'POST',
        idempotencyKey: input.idempotencyKey,
        body: {
          intent: 'CAPTURE',
          purchase_units: [
            {
              reference_id: String(input.billingAccountId),
              custom_id: `billing:${input.billingAccountId}:${input.metadata.product_code}:${input.metadata.plan_code}`,
              invoice_id: `billing-${input.billingAccountId}-${input.idempotencyKey ?? Date.now()}`,
              amount: {
                currency_code: (input.currency ?? 'usd').toUpperCase(),
                value: centsToAmount(input.unitAmount)
              }
            }
          ],
          payment_source: {
            paypal: {
              experience_context: {
                payment_method_preference: 'IMMEDIATE_PAYMENT_REQUIRED',
                landing_page: 'LOGIN',
                user_action: 'PAY_NOW',
                return_url: input.successUrl,
                cancel_url: input.cancelUrl
              }
            }
          }
        }
      });
      const url = approvalUrl(order.links);
      if (!url) badRequest('PayPal did not return an approval URL.');
      return {
        provider: this.provider,
        checkoutUrl: url,
        providerSessionId: order.id,
        expiresAt: null
      };
    }

    const subscription = await this.request<PayPalSubscription>('/v1/billing/subscriptions', {
      method: 'POST',
      idempotencyKey: input.idempotencyKey,
      body: {
        plan_id: input.providerPriceId,
        custom_id: `billing:${input.billingAccountId}:${input.metadata.product_code}:${input.metadata.plan_code}`,
        application_context: {
          brand_name: input.metadata.product_code,
          user_action: 'SUBSCRIBE_NOW',
          return_url: input.successUrl,
          cancel_url: input.cancelUrl
        }
      }
    });
    const url = approvalUrl(subscription.links);
    if (!url) badRequest('PayPal did not return a subscription approval URL.');
    return {
      provider: this.provider,
      checkoutUrl: url,
      providerSessionId: subscription.id,
      expiresAt: null
    };
  }

  async createPortalSession(): Promise<{ provider: 'paypal'; portalUrl: string }> {
    badRequest('PayPal does not support a Billing-managed customer portal URL.');
    throw new Error('Unreachable.');
  }

  async finalizeCheckoutSession(input: {
    providerSessionId: string;
    mode: 'subscription' | 'payment';
  }): Promise<ProviderCheckoutFinalizationResult> {
    if (input.mode === 'subscription') {
      const subscription = await this.request<PayPalSubscription & Record<string, unknown>>(
        `/v1/billing/subscriptions/${input.providerSessionId}`,
        {
          method: 'GET'
        }
      );
      return {
        provider: this.provider,
        providerSessionId: input.providerSessionId,
        status: subscription.status ?? 'UNKNOWN',
        raw: subscription,
        subscription: {
          providerSubscriptionId: subscription.id,
          status: mapSubscriptionStatus(subscription.status),
          rawStatus: subscription.status ?? null,
          metadata: subscription
        }
      };
    }

    const order = await this.request<PayPalOrder & Record<string, unknown>>(
      `/v2/checkout/orders/${input.providerSessionId}`,
      {
        method: 'GET'
      }
    );
    if (order.status === 'APPROVED') {
      const captured = await this.captureCheckoutSession(input.providerSessionId);
      return this.toOrderFinalization(input.providerSessionId, captured as PayPalOrder & Record<string, unknown>);
    }
    return this.toOrderFinalization(input.providerSessionId, order);
  }

  async verifyWebhook(
    payload: Buffer,
    _signature: string,
    headers: Record<string, string | string[] | undefined> = {}
  ): Promise<VerifiedProviderEvent> {
    const transmissionId = header(headers, 'paypal-transmission-id');
    const transmissionTime = header(headers, 'paypal-transmission-time');
    const certUrl = header(headers, 'paypal-cert-url');
    const authAlgo = header(headers, 'paypal-auth-algo');
    const transmissionSig = header(headers, 'paypal-transmission-sig');
    if (!transmissionId || !transmissionTime || !certUrl || !authAlgo || !transmissionSig) {
      badRequest('Missing PayPal webhook verification headers.');
    }
    const webhookId = configService.getOptionalString('paypal.webhookId');
    if (!webhookId) throw new Error('paypal.webhookId is required for PayPal webhooks.');
    const event = JSON.parse(payload.toString('utf8')) as { id?: string; event_type?: string };
    const verification = await this.request<{ verification_status: string }>(
      '/v1/notifications/verify-webhook-signature',
      {
        method: 'POST',
        body: {
          transmission_id: transmissionId,
          transmission_time: transmissionTime,
          cert_url: certUrl,
          auth_algo: authAlgo,
          transmission_sig: transmissionSig,
          webhook_id: webhookId,
          webhook_event: event
        }
      }
    );
    if (verification.verification_status !== 'SUCCESS') badRequest('PayPal webhook signature verification failed.');
    return {
      provider: this.provider,
      providerEventId: event.id ?? `${event.event_type ?? 'unknown'}:${Date.now()}`,
      eventType: event.event_type ?? 'unknown',
      payload: event
    };
  }

  async captureCheckoutSession(providerSessionId: string) {
    return this.request<Record<string, unknown>>(`/v2/checkout/orders/${providerSessionId}/capture`, {
      method: 'POST',
      idempotencyKey: `billing:paypal:capture:${providerSessionId}`
    });
  }

  async verifiedSubscriptionEnvironment(input: {
    providerSubscriptionId: string; billingAccountId: number; productCode: string;
  }): Promise<string | null> {
    const subscription = await this.request<{ id: string; custom_id?: string }>(
      `/v1/billing/subscriptions/${encodeURIComponent(input.providerSubscriptionId)}`, { method: 'GET' });
    const binding = subscription.custom_id?.split(':');
    if (subscription.id !== input.providerSubscriptionId || binding?.length !== 4
      || binding[0] !== 'billing' || binding[1] !== String(input.billingAccountId)
      || binding[2] !== input.productCode) return null;
    const origin = new URL(this.baseUrl).origin;
    if (origin === 'https://api-m.sandbox.paypal.com') return 'sandbox';
    return origin === 'https://api-m.paypal.com' ? 'production' : null;
  }

  async cancelSubscription(input: {
    providerSubscriptionId: string;
    mode: 'period_end' | 'immediate';
    idempotencyKey?: string | undefined;
  }) {
    if (input.mode === 'period_end') {
      badRequest(
        'PayPal does not support Stripe-style cancel at period end through this adapter. Use suspend or immediate cancel.'
      );
    }
    await this.request<void>(`/v1/billing/subscriptions/${input.providerSubscriptionId}/cancel`, {
      method: 'POST',
      idempotencyKey: input.idempotencyKey,
      body: { reason: 'Cancelled from Billing Admin.' }
    });
    return {
      provider: this.provider,
      providerSubscriptionId: input.providerSubscriptionId,
      status: 'cancelled',
      cancelAtPeriodEnd: false
    };
  }

  async resumeSubscription(input: {
    providerSubscriptionId: string;
    reason?: string;
    idempotencyKey?: string | undefined;
  }) {
    await this.request<void>(`/v1/billing/subscriptions/${input.providerSubscriptionId}/activate`, {
      method: 'POST',
      idempotencyKey: input.idempotencyKey,
      body: { reason: input.reason ?? 'Reactivated from Billing Admin.' }
    });
    return {
      provider: this.provider,
      providerSubscriptionId: input.providerSubscriptionId,
      status: 'active'
    };
  }

  async changeSubscriptionPlan(input: {
    providerSubscriptionId: string;
    providerPriceId: string;
    returnUrl: string;
    cancelUrl: string;
    idempotencyKey?: string | undefined;
    metadata?: Record<string, string> | undefined;
  }) {
    const revised = await this.request<PayPalSubscription>(
      `/v1/billing/subscriptions/${input.providerSubscriptionId}/revise`,
      {
        method: 'POST',
        idempotencyKey: input.idempotencyKey,
        body: {
          plan_id: input.providerPriceId,
          application_context: {
            brand_name: input.metadata?.product_code ?? 'Billing',
            return_url: input.returnUrl,
            cancel_url: input.cancelUrl
          }
        }
      }
    );
    return {
      provider: this.provider,
      providerSubscriptionId: input.providerSubscriptionId,
      status: revised.status ?? 'approval_required',
      approvalUrl: approvalUrl(revised.links)
    };
  }

  async createRefund(input: {
    providerPaymentIntentId?: string | null | undefined;
    providerChargeId?: string | null | undefined;
    amount?: number | null | undefined;
    reason?: string | null | undefined;
    idempotencyKey?: string | undefined;
    metadata?: Record<string, string> | undefined;
  }) {
    const captureId = input.providerChargeId ?? input.providerPaymentIntentId;
    if (!captureId) badRequest('PayPal refunds require a provider capture id.');
    const refund = await this.request<PayPalRefund>(`/v2/payments/captures/${captureId}/refund`, {
      method: 'POST',
      idempotencyKey: input.idempotencyKey,
      body: input.amount
        ? {
            amount: {
              value: centsToAmount(input.amount),
              currency_code: 'USD'
            },
            note_to_payer: input.reason ?? undefined,
            custom_id: input.metadata?.billing_purchase_id
          }
        : {}
    });
    return {
      provider: this.provider,
      providerRefundId: refund.id,
      status: refund.status ?? null,
      amount: refund.amount?.value ? Math.round(Number(refund.amount.value) * 100) : (input.amount ?? null),
      currency: refund.amount?.currency_code?.toLowerCase() ?? null
    };
  }

  async listReconciliationSnapshots(): Promise<ProviderReconciliationSnapshot[]> {
    return [];
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const clientId = configService.getOptionalString('paypal.clientId');
    const clientSecret = configService.getOptionalString('paypal.clientSecret');
    if (!clientId || !clientSecret)
      throw new Error('paypal.clientId and paypal.clientSecret are required when PayPal is enabled.');
    const response = await fetch(`${this.baseUrl}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=client_credentials'
    });
    if (!response.ok) throw new Error(`PayPal OAuth failed: ${response.status} ${await response.text()}`);
    const token = (await response.json()) as PayPalToken;
    this.token = { value: token.access_token, expiresAt: Date.now() + token.expires_in * 1000 };
    return this.token.value;
  }

  private toOrderFinalization(
    providerSessionId: string,
    order: PayPalOrder & Record<string, unknown>
  ): ProviderCheckoutFinalizationResult {
    const capture = extractCaptures(order)[0];
    return {
      provider: this.provider,
      providerSessionId,
      status: order.status ?? capture?.status ?? 'UNKNOWN',
      raw: order,
      capture: capture
        ? {
            providerPaymentIntentId: providerSessionId,
            providerChargeId: capture.id ?? null,
            status: capture.status ?? 'UNKNOWN',
            amount: parsePayPalAmount(capture.amount?.value),
            currency: capture.amount?.currency_code?.toLowerCase() ?? null,
            raw: capture
          }
        : undefined
    };
  }

  private async request<T>(
    path: string,
    input: { method: string; body?: unknown; idempotencyKey?: string | undefined }
  ): Promise<T> {
    const requestInit: RequestInit = {
      method: input.method,
      headers: {
        authorization: `Bearer ${await this.accessToken()}`,
        accept: 'application/json',
        'content-type': 'application/json',
        ...(input.idempotencyKey ? { 'PayPal-Request-Id': input.idempotencyKey.slice(0, 100) } : {})
      }
    };
    if (input.body !== undefined) {
      requestInit.body = JSON.stringify(input.body);
    }
    const response = await fetch(`${this.baseUrl}${path}`, requestInit);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!response.ok) throw new Error(`PayPal API ${input.method} ${path} failed: ${response.status} ${text}`);
    return text ? (JSON.parse(text) as T) : (undefined as T);
  }
}

function extractCaptures(resource: unknown): PayPalCapture[] {
  const units =
    (resource as { purchase_units?: Array<{ payments?: { captures?: PayPalCapture[] } }> } | null)?.purchase_units ??
    [];
  return units.flatMap((unit) => unit.payments?.captures ?? []);
}

function parsePayPalAmount(value: string | undefined): number | null {
  if (!value) return null;
  return Math.round(Number(value) * 100);
}

function mapSubscriptionStatus(status: string | undefined): string {
  if (status === 'ACTIVE') return 'active';
  if (status === 'SUSPENDED') return 'paused';
  if (status === 'CANCELLED' || status === 'EXPIRED') return 'canceled';
  if (status === 'APPROVAL_PENDING') return 'incomplete';
  return 'incomplete';
}

function header(headers: Record<string, string | string[] | undefined>, key: string): string {
  const lowerKey = key.toLowerCase();
  const value = Object.entries(headers).find(([name]) => name.toLowerCase() === lowerKey)?.[1];
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}
