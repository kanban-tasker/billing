import { GooglePlayTokenExecutionContext } from '../GooglePlayTokenExecutionContext.js';
import type { ConfigService } from '@gaia-framework/config';
import { injectable, unmanaged } from 'inversify';
import { configService } from '../../../../config.js';
import type {
  GooglePlayProductType,
  GooglePlayPublisher,
  GooglePlayPurchaseSnapshot,
  GooglePlayVoidedPurchase
} from '../../domain/GooglePlayPublisher.js';
import { GooglePlayPublisherError } from '../../domain/GooglePlayPublisher.js';
import {
  createGooglePlayAccessTokenProvider,
  type GooglePlayAccessTokenProvider
} from './GooglePlayAccessTokenProvider.js';
import { GooglePlayPublisherFaultGate } from './GooglePlayPublisherFaultGate.js';

@injectable()
export class GooglePlayPublisherClient implements GooglePlayPublisher {
  private readonly auth: GooglePlayAccessTokenProvider;

  constructor(
    @unmanaged() private readonly config: ConfigService = configService,
    @unmanaged() auth?: GooglePlayAccessTokenProvider,
    @unmanaged() private readonly faultGate: GooglePlayPublisherFaultGate = new GooglePlayPublisherFaultGate(config)
  ) {
    this.auth = auth ?? createGooglePlayAccessTokenProvider();
  }

  async getPurchase(input: {
    packageName: string;
    productId: string | null;
    productType: GooglePlayProductType | null;
    purchaseToken: string;
  }): Promise<GooglePlayPurchaseSnapshot> {
    if (input.productType === 'subscription') return this.getSubscription(input);
    if (input.productType === 'one_time') return this.getOneTimeProduct(input);
    try {
      return await this.getSubscription(input);
    } catch (error) {
      if (!isPurchaseNotFound(error)) throw error;
      return this.getOneTimeProduct(input);
    }
  }

  async acknowledgeSubscription(input: {
    packageName: string;
    productId: string;
    purchaseToken: string;
  }): Promise<void> {
    await this.request(
      'acknowledge_subscription',
      `/androidpublisher/v3/applications/${part(input.packageName)}/purchases/subscriptions/${part(input.productId)}/tokens/${part(input.purchaseToken)}:acknowledge`,
      { method: 'POST', body: '{}' }
    );
  }

  async consumeProduct(input: { packageName: string; productId: string; purchaseToken: string }): Promise<void> {
    await this.request(
      'consume_product',
      `/androidpublisher/v3/applications/${part(input.packageName)}/purchases/products/${part(input.productId)}/tokens/${part(input.purchaseToken)}:consume`,
      { method: 'POST' }
    );
  }

  async listVoidedPurchases(input: { packageName: string; startTime?: Date }): Promise<GooglePlayVoidedPurchase[]> {
    const purchases: GooglePlayVoidedPurchase[] = [];
    const seenPageTokens = new Set<string>();
    let pageToken: string | null = null;
    do {
      const body = await this.listVoidedPurchasesPage(input, pageToken);
      if (body.voidedPurchases !== undefined && !Array.isArray(body.voidedPurchases)) {
        throw new GooglePlayPublisherError('Invalid voided purchases page.', 'publisher_invalid_response', true);
      }
      purchases.push(...array(body.voidedPurchases).map(toVoidedPurchase));
      pageToken = nextVoidPageToken(body.tokenPagination);
      if (pageToken && seenPageTokens.has(pageToken)) {
        throw new GooglePlayPublisherError(
          'Google Publisher returned a repeated page token.',
          'publisher_invalid_pagination',
          false
        );
      }
      if (pageToken) seenPageTokens.add(pageToken);
    } while (pageToken);
    return purchases;
  }

  private async listVoidedPurchasesPage(
    input: { packageName: string; startTime?: Date },
    pageToken: string | null
  ): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({
      maxResults: '1000',
      type: '1',
      includeQuantityBasedPartialRefund: 'true'
    });
    if (input.startTime) params.set('startTime', String(input.startTime.getTime()));
    if (pageToken) params.set('token', pageToken);
    return this.request(
      'list_voided_purchases',
      `/androidpublisher/v3/applications/${part(input.packageName)}/purchases/voidedpurchases?${params}`
    );
  }

  private async getSubscription(input: {
    packageName: string;
    productId: string | null;
    purchaseToken: string;
  }): Promise<GooglePlayPurchaseSnapshot> {
    const body = await this.request(
      'get_subscription',
      `/androidpublisher/v3/applications/${part(input.packageName)}/purchases/subscriptionsv2/tokens/${part(input.purchaseToken)}`
    );
    const lineItems = array(body.lineItems);
    const lineItem = lineItems[0] ?? {};
    const externalAccount = object(body.externalAccountIdentifiers);
    const autoRenewingPlan = object(lineItem.autoRenewingPlan);
    const offerDetails = object(lineItem.offerDetails);
    const rawState = string(body.subscriptionState) ?? 'SUBSCRIPTION_STATE_UNSPECIFIED';
    return {
      providerEnvironment: body.testPurchase ? 'test' : 'production',
      productId: requiredProductId(lineItem.productId, input.productId),
      productType: 'subscription',
      purchaseState: normalizeSubscriptionState(rawState),
      rawProviderStatus: rawState,
      acknowledgementState:
        string(body.acknowledgementState) === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED' ? 'completed' : 'pending',
      consumptionState: 'not_required',
      purchaseTime: dateFromIso(body.startTime),
      expiryTime: dateFromIso(lineItem.expiryTime),
      cancelAtPeriodEnd: autoRenewingPlan.autoRenewEnabled === false,
      obfuscatedAccountId: string(externalAccount.obfuscatedExternalAccountId),
      basePlanId: string(offerDetails.basePlanId),
      linkedPurchaseToken: string(body.linkedPurchaseToken),
      latestOrderId: string(lineItem.latestSuccessfulOrderId),
      quantity: lineItems.length
    };
  }

  private async getOneTimeProduct(input: {
    packageName: string;
    productId: string | null;
    purchaseToken: string;
  }): Promise<GooglePlayPurchaseSnapshot> {
    const body = await this.request(
      'get_one_time_product',
      `/androidpublisher/v3/applications/${part(input.packageName)}/purchases/productsv2/tokens/${part(input.purchaseToken)}`
    );
    const lineItems = array(body.productLineItem);
    const lineItem = lineItems[0] ?? {};
    const stateContext = object(body.purchaseStateContext);
    const rawState = productPurchaseState(stateContext.purchaseState);
    const offerDetails = lineItems.map((item) => object(item.productOfferDetails));
    return {
      providerEnvironment: body.testPurchaseContext ? 'test' : 'production',
      productId: requiredProductId(lineItem.productId, input.productId),
      productType: 'one_time',
      purchaseState: rawState === 'PURCHASED' ? 'active' : rawState === 'PENDING' ? 'pending' : 'canceled',
      rawProviderStatus: rawState,
      acknowledgementState:
        string(body.acknowledgementState) === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED' ? 'completed' : 'pending',
      consumptionState: offerDetails.every((offer) => string(offer.consumptionState) === 'CONSUMPTION_STATE_CONSUMED')
        ? 'completed'
        : 'pending',
      purchaseTime: dateFromIso(body.purchaseCompletionTime),
      expiryTime: null,
      cancelAtPeriodEnd: false,
      obfuscatedAccountId: string(body.obfuscatedExternalAccountId),
      basePlanId: null,
      linkedPurchaseToken: null,
      latestOrderId: string(body.orderId),
      quantity: offerDetails.reduce((total, offer) => total + positiveQuantity(offer.quantity), 0)
    };
  }

  private async request(
    operation: string,
    path: string,
    init: { method?: string; body?: string } = {}
  ): Promise<Record<string, unknown>> {
    this.faultGate.assertAvailable();
    const ownershipSignal = GooglePlayTokenExecutionContext.signal();
    let accessToken: string | null | undefined;
    try {
      accessToken = await this.auth.getAccessToken();
    } catch {
      throw new GooglePlayPublisherError(
        'Google Publisher authentication could not obtain an access token.',
        'publisher_auth_request_failed',
        true
      );
    }
    if (!accessToken)
      throw new GooglePlayPublisherError(
        'Google Publisher authentication is unavailable.',
        'publisher_auth_unavailable',
        false
      );
    ownershipSignal?.throwIfAborted();
    let response: Response;
    try {
      response = await fetch(`${this.config.getString('googlePlay.publisherBaseUrl')}${path}`, {
        method: init.method ?? 'GET',
        ...(init.body ? { body: init.body } : {}),
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: 'application/json',
          ...(init.body ? { 'content-type': 'application/json' } : {})
        },
        signal: AbortSignal.any([
          AbortSignal.timeout(this.config.getNumber('googlePlay.requestTimeoutMs')),
          ...(ownershipSignal ? [ownershipSignal] : [])
        ])
      });
    } catch {
      throw new GooglePlayPublisherError(
        `Google Play Publisher ${operation} could not be reached.`,
        'publisher_network_error',
        true
      );
    }
    if (!response.ok) {
      throw publisherHttpError(operation, response.status, response.headers.get('retry-after'));
    }
    if (init.method === 'POST') {
      // Acknowledge and consume have empty successful responses.
      await response.body?.cancel();
      if (response.status === 200 || response.status === 204) return {};
      throw new GooglePlayPublisherError('Unexpected finalization response.', 'publisher_invalid_response', true);
    }
    try {
      const body: unknown = await response.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected an object response.');
      return body as Record<string, unknown>;
    } catch {
      throw new GooglePlayPublisherError(
        `Google Play Publisher ${operation} returned an invalid response.`,
        'publisher_invalid_response',
        true
      );
    }
  }
}

function publisherHttpError(operation: string, status: number, retryAfter: string | null): GooglePlayPublisherError {
  const retryable = status === 409 || status === 429 || status >= 500;
  const code =
    status === 401 || status === 403
      ? 'publisher_configuration_error'
      : status === 404 || status === 410
        ? 'purchase_not_found'
        : `publisher_http_${status}`;
  return new GooglePlayPublisherError(
    `Google Play Publisher ${operation} failed with HTTP ${status}.`,
    code,
    retryable,
    retryAfterMs(retryAfter),
    status
  );
}

function normalizeSubscriptionState(value: string): GooglePlayPurchaseSnapshot['purchaseState'] {
  const state = value.replace('SUBSCRIPTION_STATE_', '');
  if (state === 'PENDING') return 'pending';
  if (state === 'ACTIVE') return 'active';
  if (state === 'IN_GRACE_PERIOD') return 'grace_period';
  if (state === 'CANCELED' || state === 'PENDING_PURCHASE_CANCELED') return 'canceled';
  if (state === 'ON_HOLD') return 'on_hold';
  if (state === 'PAUSED') return 'paused';
  return 'expired';
}

function productPurchaseState(value: unknown): string {
  if (value === 'PURCHASED') return 'PURCHASED';
  if (value === 'PENDING') return 'PENDING';
  return 'CANCELED';
}

function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : Math.max(0, date.getTime() - Date.now());
}

function nextVoidPageToken(pagination: unknown): string | null {
  if (pagination === undefined) return null;
  if (pagination && typeof pagination === 'object' && !Array.isArray(pagination)) {
    const next = object(pagination).nextPageToken;
    if (next == null || next === '') return null;
    if (typeof next === 'string' && next.trim()) return next;
  }
  throw new GooglePlayPublisherError('Invalid voided purchases pagination.', 'publisher_invalid_pagination', true);
}

function toVoidedPurchase(entry: Record<string, unknown>): GooglePlayVoidedPurchase {
  const purchaseToken = string(entry.purchaseToken);
  const orderId = string(entry.orderId);
  const voidedAt = dateFromMillis(entry.voidedTimeMillis);
  if (!purchaseToken || !orderId || !voidedAt || !Number.isFinite(voidedAt.getTime())) {
    throw new GooglePlayPublisherError('Invalid voided purchase record.', 'publisher_invalid_response', true);
  }
  return {
    purchaseToken, orderId, voidedAt,
    reason: String(entry.voidedReason ?? 'unknown'),
    source: String(entry.voidedSource ?? 'unknown'),
    quantity: positiveQuantity(entry.voidedQuantity)
  };
}

function requiredProductId(value: unknown, fallback: string | null): string {
  const productId = string(value) ?? fallback;
  if (!productId) {
    throw new GooglePlayPublisherError(
      'Google Play Publisher response did not identify a product.',
      'publisher_invalid_response',
      true
    );
  }
  return productId;
}

function positiveQuantity(value: unknown): number {
  const quantity = Number(value ?? 1);
  return Number.isInteger(quantity) && quantity > 0 ? quantity : 1;
}

function isPurchaseNotFound(error: unknown): boolean {
  return error instanceof GooglePlayPublisherError && error.code === 'purchase_not_found';
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function array(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(object) : [];
}

function string(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function dateFromIso(value: unknown): Date | null {
  const text = string(value);
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

function dateFromMillis(value: unknown): Date | null {
  const millis = Number(value);
  if (!Number.isFinite(millis) || millis <= 0) return null;
  return new Date(millis);
}

function part(value: string): string {
  return encodeURIComponent(value);
}
