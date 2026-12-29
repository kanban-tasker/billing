export type GooglePlayProductType = 'subscription' | 'one_time';

export type GooglePlayPurchaseState =
  | 'pending'
  | 'active'
  | 'grace_period'
  | 'canceled'
  | 'on_hold'
  | 'paused'
  | 'expired'
  | 'revoked';

export interface GooglePlayPurchaseSnapshot {
  providerEnvironment: 'production' | 'test';
  productId: string;
  productType: GooglePlayProductType;
  purchaseState: GooglePlayPurchaseState;
  rawProviderStatus: string;
  acknowledgementState: 'pending' | 'completed' | 'not_required';
  consumptionState: 'pending' | 'completed' | 'not_required';
  purchaseTime: Date | null;
  expiryTime: Date | null;
  cancelAtPeriodEnd: boolean;
  obfuscatedAccountId: string | null;
  basePlanId: string | null;
  linkedPurchaseToken: string | null;
  latestOrderId: string | null;
  quantity: number;
}

export interface GooglePlayVoidedPurchase {
  purchaseToken: string;
  orderId: string;
  voidedAt: Date;
  reason: string;
  source: string;
  quantity: number;
}

export interface GooglePlayPublisher {
  getPurchase(input: {
    packageName: string;
    productId: string | null;
    productType: GooglePlayProductType | null;
    purchaseToken: string;
  }): Promise<GooglePlayPurchaseSnapshot>;
  acknowledgeSubscription(input: {
    packageName: string;
    productId: string;
    purchaseToken: string;
  }): Promise<void>;
  consumeProduct(input: {
    packageName: string;
    productId: string;
    purchaseToken: string;
  }): Promise<void>;
  listVoidedPurchases(input: {
    packageName: string;
    startTime?: Date;
  }): Promise<GooglePlayVoidedPurchase[]>;
}

export class GooglePlayPublisherError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly retryable: boolean,
    public readonly retryAfterMs?: number,
    public readonly httpStatus?: number
  ) {
    super(message);
  }
}

export function requireSubscriptionOrder(order: string | null): void {
  if (!order) {
    throw new GooglePlayPublisherError('Google Play has not confirmed the subscription order.',
      'publisher_missing_subscription_order', true);
  }
}
