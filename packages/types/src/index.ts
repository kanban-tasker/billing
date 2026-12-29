export type BillingProvider = 'stripe' | 'paypal' | 'apple' | 'google_play';
export type ProviderEnvironment = 'default' | 'production' | 'sandbox' | 'test';
export type BillingAccessSource = 'free' | 'provider_subscription' | 'complimentary';
export type BillingAccessGrantType = 'store_review' | 'support' | 'promotion' | 'employee';
export type BillingManagementMode = 'stripe' | 'app_store' | 'play_store' | 'complimentary' | 'disabled';
export type BillingInterval = 'free' | 'month' | 'year' | 'one_time' | 'usage';
export type CheckoutMode = 'subscription' | 'payment';
export type BillingAccountType = 'user' | 'team' | 'organization' | 'workspace';
export type PurchaseEntitlementPolicy = 'keep' | 'manual_review' | 'revoke_on_full_refund';
export type DisputeEntitlementPolicy = 'manual_review' | 'suspend_on_dispute' | 'revoke_on_lost_dispute';
export type PurchaseStatus =
  | 'pending'
  | 'completed'
  | 'failed'
  | 'refunded'
  | 'partially_refunded'
  | 'disputed'
  | 'dispute_won'
  | 'dispute_lost'
  | 'manual_review'
  | 'canceled';
export type SubscriptionStatus =
  | 'none'
  | 'incomplete'
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'paused';

export type EntitlementValue =
  | { type: 'boolean'; value: boolean }
  | { type: 'number'; value: number }
  | { type: 'string'; value: string }
  | { type: 'json'; value: unknown };

export interface ProductDto {
  id: number;
  productCode: string;
  name: string;
  description: string | null;
  defaultProvider: BillingProvider;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PlanDto {
  id: number;
  productCode: string;
  planCode: string;
  displayName: string;
  description: string | null;
  billingInterval: BillingInterval;
  purchaseEntitlementPolicy: PurchaseEntitlementPolicy;
  disputeEntitlementPolicy: DisputeEntitlementPolicy;
  public: boolean;
  sortOrder: number;
  enabled: boolean;
  currency?: string | null;
  unitAmount?: number | null;
  checkoutAvailable?: boolean;
  checkoutProvider?: 'stripe' | 'paypal' | null;
  checkoutUnavailableReason?: string | null;
  entitlements?: Record<string, EntitlementValue['value']>;
  createdAt: string;
  updatedAt: string;
}

export interface EntitlementDto {
  id: number;
  productCode: string;
  planCode: string;
  featureKey: string;
  value: EntitlementValue;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderPriceMappingDto {
  id: number;
  productCode: string;
  planCode: string;
  provider: BillingProvider;
  priceVariantCode: string;
  providerProductId: string | null;
  providerPriceId: string;
  lookupKey: string | null;
  currency: string;
  unitAmount: number | null;
  active: boolean;
  metadata: unknown;
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BillingAccountDto {
  id: number;
  productCode: string;
  externalAccountId: string;
  externalAccountType: BillingAccountType;
  email: string | null;
  displayName: string | null;
  deletedAt?: string | null;
  contactDeletedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BillingAccountDeletionRequestDto {
  accountId: string;
  accountType: BillingAccountType;
  reason?: string | null;
  requestedBy?: string | null;
}

export interface BillingAccountDeletionResultDto {
  productCode: string;
  accountId: string;
  deleted: boolean;
  contactAnonymized: boolean;
  canceledSubscriptions: Array<{
    provider: BillingProvider;
    providerSubscriptionId: string;
    status: string;
  }>;
  warnings: string[];
  warningCodes?: string[];
}

export interface BillingStatusDto {
  productCode: string;
  accountId: string;
  accountType: BillingAccountType;
  planCode: string | null;
  subscriptionStatus: SubscriptionStatus;
  currentPeriodStart?: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  provider: BillingProvider | null;
  accessSource?: BillingAccessSource;
  accessGrantType?: BillingAccessGrantType | null;
  accessExpiresAt?: string | null;
  managementMode?: BillingManagementMode;
  pendingPlanCode?: string | null;
  pendingProductId?: string | null;
  pendingEffectiveDate?: string | null;
}

export interface PurchaseDto {
  id: number;
  billingAccountId: number;
  productCode: string;
  planCode: string;
  planDisplayName: string | null;
  billingInterval: BillingInterval;
  billingType: 'One-time payment';
  externalAccountId: string | null;
  externalAccountType: BillingAccountType | null;
  accountEmail: string | null;
  accountDisplayName: string | null;
  provider: BillingProvider;
  providerEnvironment?: ProviderEnvironment | null;
  priceVariantCode: string;
  checkoutMode: 'payment';
  providerCheckoutSessionId: string;
  providerPaymentIntentId: string | null;
  providerChargeId: string | null;
  status: PurchaseStatus;
  amount: number | null;
  refundedAmount: number;
  disputedAmount: number;
  refundStatus: string | null;
  disputeStatus: string | null;
  currency: string;
  metadata: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface EntitlementsDto {
  productCode: string;
  accountId: string;
  planCode: string | null;
  subscriptionStatus: SubscriptionStatus;
  features: Record<string, EntitlementValue['value']>;
}

export interface CheckoutSessionRequest {
  accountId: string;
  accountType: BillingAccountType;
  email?: string | undefined;
  displayName?: string | undefined;
  planCode: string;
  provider?: BillingProvider | undefined;
  priceVariantCode?: string | undefined;
  currency?: string | undefined;
  idempotencyKey?: string | undefined;
  successUrl: string;
  cancelUrl: string;
}

export interface CheckoutSessionResponse {
  provider: BillingProvider;
  checkoutUrl: string;
  providerSessionId: string;
}

export interface FinalizeCheckoutSessionRequest {
  provider: BillingProvider;
  providerSessionId: string;
  accountId?: string | undefined;
  accountType?: BillingAccountType | undefined;
}

export interface CheckoutCreditGrantSummary {
  id: number;
  productCode: string;
  planCode: string;
  meterCode: string;
  grantType: string;
  creditsGranted: number;
  creditsRemaining: number;
  sourceProvider?: BillingProvider | 'admin' | 'promo' | null | undefined;
  sourceType?: string | null | undefined;
  sourceId?: string | null | undefined;
  createdAt: string;
}

export interface FinalizeCheckoutSessionResponse {
  provider: BillingProvider;
  providerSessionId: string;
  status: string;
  checkoutMode: CheckoutMode | null;
  fulfilled: boolean;
  purchaseId?: number | undefined;
  subscriptionId?: string | undefined;
  message?: string | undefined;
  creditGrant?: CheckoutCreditGrantSummary | undefined;
}

export interface AppleTransactionVerifyRequest {
  recoverSubscription?: boolean | undefined;
  applyMissedPurchase?: boolean | undefined;
  accountId: string;
  accountType: BillingAccountType;
  email?: string | undefined;
  displayName?: string | undefined;
  signedTransactionInfo?: string | undefined;
  transactionId?: string | undefined;
}

export interface AppleTransactionVerifyResponse {
  provider: 'apple';
  productCode: string;
  planCode: string;
  status: string;
  fulfilled: boolean;
  purchaseId?: number | undefined;
  subscriptionId?: string | undefined;
  transactionId: string;
  originalTransactionId: string | null;
  productId: string;
  subscriptionEntitled: boolean | null;
  creditGrant?: CheckoutCreditGrantSummary | undefined;
}

export interface BillingPlanAccessGrantDto {
  id: number;
  billingAccountId: number;
  productCode: string;
  planCode: string;
  grantType: BillingAccessGrantType;
  storeContext: 'microsoft_store' | 'app_store' | 'play_store' | null;
  status: 'active' | 'revoked' | 'expired';
  startsAt: string;
  expiresAt: string;
  reasonCode: string;
  safeNote: string | null;
  idempotencyKey: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

export interface BillingTestPurchaseAuthorizationDto {
  id: number;
  billingAccountId: number;
  productCode: string;
  provider: 'apple' | 'google_play';
  providerEnvironment: 'sandbox' | 'test';
  providerProductId: string;
  purchaseKind: 'subscription' | 'consumable';
  validFrom: string;
  expiresAt: string;
  status: 'active' | 'revoked' | 'expired';
  maxDistinctTransactions: number;
  consumedDistinctTransactions: number;
  remainingDistinctTransactions: number;
  batchId: string;
  reasonCode: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

export interface ApplePurchaseContextResponse {
  /** Staging only. Snapshot for the test checkout UI, never a grant or proof of payment. */
  sandboxSubscriptionProducts?: string[];
  recoveryEnvironments?: string[];
  resolutionVersion?: number;
  accountScope?: string;
  appAccountToken: string;
}

export type GooglePlayProductType = 'subscription' | 'one_time';
export type GooglePlayPurchaseFinalizationStatus = 'not_required' | 'pending' | 'completed' | 'failed';

export interface GooglePlayCatalogItem {
  planCode: string;
  productId: string;
  productType: GooglePlayProductType;
  basePlanId: string | null;
  creditAmount: number | null;
}

export interface GooglePlayCatalogResponse {
  packageName: string;
  items: GooglePlayCatalogItem[];
}

export interface GooglePlayPurchaseContextRequest {
  accountId: string;
  accountType: BillingAccountType;
}

export interface GooglePlayPurchaseContextResponse {
  obfuscatedAccountId: string;
}

export interface GooglePlayPurchaseVerifyRequest {
  accountId: string;
  accountType: BillingAccountType;
  email?: string | undefined;
  displayName?: string | undefined;
  purchaseToken: string;
  productId: string;
  productType: GooglePlayProductType;
}

export interface GooglePlayPurchaseVerifyResponse {
  provider: 'google_play';
  productCode: string;
  planCode: string;
  productId: string;
  basePlanId: string | null;
  status: string;
  fulfilled: boolean;
  subscriptionEntitled: boolean | null;
  subscriptionId?: string | undefined;
  purchaseId?: number | undefined;
  finalizationStatus: GooglePlayPurchaseFinalizationStatus;
  creditGrant?: CheckoutCreditGrantSummary | undefined;
}

export interface PortalSessionRequest {
  accountId: string;
  accountType: BillingAccountType;
  provider?: BillingProvider | undefined;
  returnUrl: string;
}

export interface PortalSessionResponse {
  provider: BillingProvider;
  portalUrl: string;
}

export interface ServiceClientDto {
  id: number;
  clientId: string;
  productCode: string;
  allowedScopes: string[];
  enabled: boolean;
  createdAt: string;
  rotatedAt: string | null;
}

export interface CreateServiceClientResponse {
  client: ServiceClientDto;
  clientSecret: string;
}

export interface ServiceIdentityDto {
  id: number;
  issuer: 'entra';
  externalClientId: string;
  externalSubject: string | null;
  displayName: string;
  productCode: string;
  allowedScopes: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderEventDto {
  id: number;
  provider: BillingProvider;
  providerEventId: string;
  eventType: string;
  processingStatus: 'received' | 'processed' | 'failed' | 'ignored';
  attemptCount: number;
  lastAttemptAt: string | null;
  lockedUntil: string | null;
  receivedAt: string;
  processedAt: string | null;
  errorMessage: string | null;
}

export interface PurchaseLifecycleEventDto {
  id: number;
  purchaseId: number;
  provider: BillingProvider;
  providerEventId: string | null;
  providerObjectId: string;
  lifecycleType: 'refund' | 'dispute' | 'payment';
  eventType: string;
  status: string;
  amount: number | null;
  currency: string;
  productCode: string | null;
  planCode: string | null;
  externalAccountId: string | null;
  accountEmail: string | null;
  metadata: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentAttemptDto {
  id: number;
  billingAccountId: number | null;
  productCode: string | null;
  planCode: string | null;
  provider: BillingProvider;
  providerInvoiceId: string | null;
  providerPaymentIntentId: string | null;
  providerSubscriptionId: string | null;
  status: string;
  amountDue: number | null;
  amountPaid: number | null;
  currency: string;
  failureReason: string | null;
  externalAccountId: string | null;
  accountEmail: string | null;
  metadata: unknown;
  attemptedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CheckoutSessionDto {
  id: number;
  billingAccountId: number;
  productCode: string;
  planCode: string;
  provider: BillingProvider;
  priceVariantCode: string;
  currency: string;
  checkoutMode: CheckoutMode;
  providerSessionId: string | null;
  status: string;
  expiresAt: string | null;
  expiredAt: string | null;
  externalAccountId: string | null;
  accountEmail: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderEventAttemptDto {
  id: number;
  providerEventRowId: number;
  triggeredBy: string;
  status: string;
  startedAt: string;
  completedAt: string | null;
  errorMessage: string | null;
  metadata: unknown;
}

export interface ProductEventDeliverySummaryDto {
  total: number;
  queued: number;
  processing: number;
  delivered: number;
  failed: number;
}

export interface ProductEventDto {
  id: number;
  eventId: string;
  schemaVersion: number;
  productCode: string;
  billingAccountId: number | null;
  externalAccountId: string;
  eventType: string;
  idempotencyKey: string;
  occurredAt: string;
  sourceProvider: string;
  sourceResourceType: string;
  sourceResourceId: string;
  payload: unknown;
  createdAt: string;
  updatedAt: string;
  deliverySummary: ProductEventDeliverySummaryDto;
}

export interface ProductEventDeliveryDto {
  id: number;
  productEventId: number;
  eventId: string;
  schemaVersion: number;
  productCode: string;
  billingAccountId: number | null;
  externalAccountId: string;
  eventType: string;
  idempotencyKey: string;
  occurredAt: string;
  sourceProvider: string;
  sourceResourceType: string;
  sourceResourceId: string;
  payload: unknown;
  subscriberKey: string;
  subscriberUrl: string;
  authMode: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  lockedAt: string | null;
  lockedBy: string | null;
  deliveredAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TimelineEventDto {
  id: number;
  productCode: string;
  billingAccountId: number | null;
  externalAccountId: string | null;
  eventTime: string;
  category: string;
  eventType: string;
  provider: BillingProvider | null;
  providerResourceId: string | null;
  relatedResourceType?: string | null;
  relatedResourceId?: string | null;
  providerDashboardUrl?: string | null;
  severity: 'info' | 'warning' | 'error';
  summary: string;
  metadata: unknown;
  createdAt: string;
}

export type BillingActivityType =
  | 'checkout'
  | 'subscription'
  | 'payment'
  | 'invoice'
  | 'capture'
  | 'refund'
  | 'dispute'
  | 'renewal'
  | 'webhook'
  | 'reconciliation'
  | 'apple_transaction'
  | 'usage'
  | 'credit_grant';

export interface BillingActivityDto {
  id: number;
  dedupeKey: string;
  productCode: string | null;
  billingAccountId: number | null;
  externalAccountId: string | null;
  planCode: string | null;
  provider: BillingProvider | null;
  activityType: BillingActivityType;
  eventType: string;
  title: string;
  summary: string | null;
  status: string;
  severity: 'info' | 'warning' | 'error';
  amount: number | null;
  currency: string | null;
  providerResourceId: string | null;
  relatedResourceType: string | null;
  relatedResourceId: string | null;
  providerDashboardUrl: string | null;
  occurredAt: string;
  metadata: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface ReconciliationRunDto {
  id: number;
  provider: BillingProvider;
  status: string;
  repair: boolean;
  startedAt: string;
  completedAt: string | null;
  checkedCount: number;
  driftCount: number;
  repairedCount: number;
  errorMessage: string | null;
  metadata: unknown;
}

export interface ReconciliationItemDto {
  id: number;
  runId: number;
  provider: BillingProvider;
  resourceType: string;
  providerResourceId: string;
  localResourceId: string | null;
  driftType: string;
  actionTaken: string;
  before: unknown;
  after: unknown;
  createdAt: string;
}

export interface AuditLogDto {
  id: number;
  adminSubject: string;
  adminEmail: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  before: unknown;
  after: unknown;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
}

export type UsageAuthority = 'internal';
export type UsageSink = 'none' | 'metronome';
export type UsageGrantType = 'monthly_subscription' | 'purchased_topup' | 'admin_grant' | 'promo';
export type UsageGrantStatus = 'active' | 'expired' | 'revoked';
export type UsageReservationStatus = 'reserved' | 'committed' | 'released' | 'expired';
export type UsageOutboxStatus = 'pending' | 'exported' | 'retrying' | 'dead_letter';

export interface UsageMeterDto {
  id: number;
  meterCode: string;
  displayName: string;
  unitName: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UsageCreditGrantDto {
  id: number;
  productCode: string;
  billingAccountId: number;
  externalAccountId: string | null;
  meterCode: string;
  grantType: UsageGrantType;
  sourceProvider: BillingProvider | 'admin' | 'promo' | null;
  sourceType: string | null;
  sourceId: string | null;
  originalAmount: number;
  remainingAmount: number;
  periodStart: string | null;
  periodEnd: string | null;
  expiresAt: string | null;
  status: UsageGrantStatus;
  metadata: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface UsageQuoteRequest {
  accountId: string;
  accountType?: BillingAccountType | undefined;
  meterCode?: string | undefined;
  featureKey: string;
  quantity?: number | undefined;
  estimatedInputTokens?: number | undefined;
  estimatedOutputTokens?: number | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface UsageQuoteResponse {
  productCode: string;
  accountId: string;
  meterCode: string;
  featureKey: string;
  estimatedQuantity: number;
  availableQuantity: number;
  allowed: boolean;
  insufficientQuantity: number;
}

export interface UsageReserveRequest extends UsageQuoteRequest {
  idempotencyKey: string;
  ttlSeconds?: number | undefined;
}

export interface UsageReserveResponse {
  reservationId: string;
  productCode: string;
  accountId: string;
  meterCode: string;
  featureKey: string;
  reservedQuantity: number;
  expiresAt: string;
  status: UsageReservationStatus;
}

export interface UsageCommitRequest {
  reservationId: string;
  idempotencyKey?: string | undefined;
  actualQuantity?: number | undefined;
  providerRequestId?: string | undefined;
  model?: string | undefined;
  inputTokens?: number | undefined;
  cachedInputTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
  outputTokens?: number | undefined;
  pricingPolicyVersion?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface UsageCommitResponse {
  usageEventId: string;
  reservationId: string;
  committedQuantity: number;
  remainingQuantity: number;
}

export interface UsageReleaseRequest {
  reservationId: string;
  reason?: string | undefined;
}

export interface UsageSummaryDto {
  nextIncludedCreditExpiryAt?: string | null;
  productCode: string;
  accountId: string;
  meterCode: string;
  periodStart: string | null;
  periodEnd: string | null;
  granted: number;
  used: number;
  reserved: number;
  remaining: number;
  breakdown?: UsageGrantBreakdownDto;
  grants: UsageCreditGrantDto[];
  recentEvents: UsageEventDto[];
  daily: UsageDailySummaryDto[];
}

export interface UsageGrantBucketDto {
  originalAmount: number;
  remainingAmount: number;
  grantCount: number;
}

export interface UsageGrantBreakdownDto {
  monthlyIncluded: UsageGrantBucketDto;
  currentPeriodIncluded?: UsageGrantBucketDto;
  rolledOverIncluded?: UsageGrantBucketDto;
  purchasedTopUp: UsageGrantBucketDto;
  promo: UsageGrantBucketDto;
  adminGrant: UsageGrantBucketDto;
  other: UsageGrantBucketDto;
  totalActive: UsageGrantBucketDto;
}

export interface UsageEventDto {
  id: string;
  productCode: string;
  billingAccountId: number;
  externalAccountId: string | null;
  meterCode: string;
  featureKey: string;
  quantity: number;
  source: string;
  providerRequestId: string | null;
  model: string | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  pricingPolicyVersion: string | null;
  idempotencyKey: string | null;
  metadata: unknown;
  occurredAt: string;
  createdAt: string;
}

export interface UsageDailySummaryDto {
  date: string;
  meterCode: string;
  featureKey: string | null;
  quantity: number;
  eventCount: number;
}

export interface UsageOutboxDto {
  id: number;
  usageEventId: string;
  sink: UsageSink;
  status: UsageOutboxStatus;
  attempts: number;
  nextAttemptAt: string | null;
  exportedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateUsageMeterRequest {
  meterCode: string;
  displayName: string;
  unitName?: string | undefined;
  enabled?: boolean | undefined;
}

export interface CreateUsageGrantRequest {
  meterCode?: string | undefined;
  grantType: UsageGrantType;
  amount: number;
  sourceType?: string | undefined;
  sourceId?: string | undefined;
  periodStart?: string | undefined;
  periodEnd?: string | undefined;
  expiresAt?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}
