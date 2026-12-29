import type {
  BillingAccountType,
  BillingProvider,
  CheckoutMode,
  EntitlementDto,
  EntitlementsDto,
  SubscriptionStatus
} from '@billing/types';

export interface CreateProviderCustomerInput {
  existingCustomerId?: string | undefined;
  idempotencyKey?: string | undefined;
  billingAccountId: number;
  email?: string | null | undefined;
  displayName?: string | null | undefined;
  metadata?: Record<string, string> | undefined;
}

export interface CreateCheckoutSessionInput {
  mode: CheckoutMode;
  billingAccountId: number;
  providerCustomerId: string;
  providerProductId?: string | null | undefined;
  providerPriceId: string;
  unitAmount?: number | null | undefined;
  currency?: string | null | undefined;
  idempotencyKey?: string | undefined;
  successUrl: string;
  cancelUrl: string;
  /** Optional payment statement label, frozen with the durable checkout request. */
  paymentStatementLabel?: string | undefined;
  metadata: Record<string, string>;
}

export interface CreatePortalSessionInput {
  providerCustomerId: string;
  returnUrl: string;
}

export interface UpdateProviderCustomerContactInput {
  providerCustomerId: string;
  idempotencyKey?: string | undefined;
  email?: string | null | undefined;
  displayName?: string | null | undefined;
}

export interface CancelSubscriptionInput {
  idempotencyKey?: string | undefined;
  providerSubscriptionId: string;
  mode: 'period_end' | 'immediate';
  metadata?: Record<string, string> | undefined;
}

export interface ResumeSubscriptionInput {
  idempotencyKey?: string | undefined;
  providerSubscriptionId: string;
  reason?: string | undefined;
}

export interface ChangeSubscriptionPlanInput {
  providerSubscriptionId: string;
  providerPriceId: string;
  returnUrl: string;
  cancelUrl: string;
  idempotencyKey?: string | undefined;
  metadata?: Record<string, string> | undefined;
}

export interface CreateRefundInput {
  providerPaymentIntentId?: string | null | undefined;
  providerChargeId?: string | null | undefined;
  amount?: number | null | undefined;
  reason?: string | null | undefined;
  idempotencyKey?: string | undefined;
  metadata?: Record<string, string> | undefined;
}

export interface ProviderCheckoutFinalizationInput {
  providerSessionId: string;
  mode: CheckoutMode;
}

export interface ProviderCheckoutFinalizationResult {
  provider: BillingProvider;
  providerSessionId: string;
  status: string;
  raw: unknown;
  capture?:
    | {
        refundedAmount?: number | undefined;
        fullyRefunded?: boolean | undefined;
        disputed?: boolean | undefined;
        providerPaymentIntentId?: string | null | undefined;
        providerChargeId?: string | null | undefined;
        status: string;
        amount?: number | null | undefined;
        currency?: string | null | undefined;
        raw: unknown;
      }
    | undefined;
  subscription?:
    | {
        providerSubscriptionId: string;
        status: string;
        rawStatus?: string | null | undefined;
        currentPeriodStart?: Date | null | undefined;
        currentPeriodEnd?: Date | null | undefined;
        cancelAtPeriodEnd?: boolean | undefined;
        metadata?: unknown;
      }
    | undefined;
}

export interface VerifiedProviderEvent {
  provider: BillingProvider;
  providerEnvironment?: 'default' | 'production' | 'sandbox' | 'test' | null | undefined;
  providerEventId: string;
  eventType: string;
  payload: unknown;
}

export interface ProviderCatalogItem {
  provider: BillingProvider;
  providerProductId: string | null;
  providerPriceId: string;
  lookupKey: string | null;
  currency: string | null;
  unitAmount: number | null;
  active: boolean;
  metadata: Record<string, string>;
}

export interface ProviderReconciliationSnapshot {
  resourceType: 'provider_event' | 'subscription' | 'checkout_session' | 'refund' | 'dispute';
  providerResourceId: string;
  status: string | null;
  metadata: Record<string, unknown>;
  /** Defaults to required. Only provider events explicitly unused by ingestion may opt out. */
  localRecordExpectation?: 'required' | 'not_ingested' | undefined;
}

export interface BillingProviderAdapter {
  provider: BillingProvider;
  findOrCreateCustomer(input: CreateProviderCustomerInput): Promise<string>;
  updateCustomerContact?(input: UpdateProviderCustomerContactInput): Promise<void>;
  createCheckoutSession(input: CreateCheckoutSessionInput): Promise<{
    provider: BillingProvider;
    checkoutUrl: string;
    providerSessionId: string;
    expiresAt?: Date | null | undefined;
  }>;
  createPortalSession(input: CreatePortalSessionInput): Promise<{
    provider: BillingProvider;
    portalUrl: string;
  }>;
  finalizeCheckoutSession?(input: ProviderCheckoutFinalizationInput): Promise<ProviderCheckoutFinalizationResult>;
  verifyWebhook(
    payload: Buffer,
    signature: string,
    headers?: Record<string, string | string[] | undefined>
  ): Promise<VerifiedProviderEvent>;
  captureCheckoutSession?(providerSessionId: string): Promise<unknown>;
  syncCatalog?(): Promise<ProviderCatalogItem[]>;
  listReconciliationSnapshots?(input?: {
    createdAfter?: Date | undefined;
    limit?: number | undefined;
  }): Promise<ProviderReconciliationSnapshot[]>;
  findPaymentIntentIdForCharge?(chargeId: string): Promise<string | null>;
  /** Read-only proof for legacy subscription rows whose environment was not recorded. */
  verifiedSubscriptionEnvironment?(input: {
    providerSubscriptionId: string; billingAccountId: number; productCode: string;
  }): Promise<string | null>;
  cancelSubscription?(input: CancelSubscriptionInput): Promise<{
    provider: BillingProvider;
    providerSubscriptionId: string;
    status: string;
    cancelAtPeriodEnd: boolean;
  }>;
  resumeSubscription?(input: ResumeSubscriptionInput): Promise<{
    provider: BillingProvider;
    providerSubscriptionId: string;
    status: string;
    approvalUrl?: string | null | undefined;
  }>;
  changeSubscriptionPlan?(input: ChangeSubscriptionPlanInput): Promise<{
    provider: BillingProvider;
    providerSubscriptionId: string;
    status: string;
    approvalUrl?: string | null | undefined;
  }>;
  createRefund?(input: CreateRefundInput): Promise<{
    provider: BillingProvider;
    providerRefundId: string;
    status: string | null;
    amount: number | null;
    currency: string | null;
  }>;
}

export function subscriptionGrantsPaidAccess(status: SubscriptionStatus): boolean {
  return status === 'active' || status === 'trialing';
}

export function resolveEntitlements(input: {
  productCode: string;
  accountId: string;
  accountType: BillingAccountType;
  planCode: string | null;
  subscriptionStatus: SubscriptionStatus;
  entitlements: EntitlementDto[];
  grantedEntitlements?: EntitlementDto[];
}): EntitlementsDto {
  const features: EntitlementsDto['features'] = {};

  if (input.planCode && (input.planCode === 'free' || subscriptionGrantsPaidAccess(input.subscriptionStatus))) {
    for (const entitlement of input.entitlements) {
      features[entitlement.featureKey] = entitlement.value.value;
    }
  }

  for (const entitlement of input.grantedEntitlements ?? []) {
    const current = features[entitlement.featureKey];
    const next = entitlement.value.value;
    if (entitlement.value.type === 'boolean') {
      features[entitlement.featureKey] = Boolean(current) || Boolean(next);
    } else if (entitlement.value.type === 'number') {
      features[entitlement.featureKey] = Math.max(
        typeof current === 'number' ? current : Number.NEGATIVE_INFINITY,
        typeof next === 'number' ? next : Number.NEGATIVE_INFINITY
      );
    } else {
      features[entitlement.featureKey] = next;
    }
  }

  return {
    productCode: input.productCode,
    accountId: input.accountId,
    planCode: input.planCode,
    subscriptionStatus: input.subscriptionStatus,
    features
  };
}
