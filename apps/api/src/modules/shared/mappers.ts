import type {
  BillingAccountDto,
  BillingStatusDto,
  EntitlementDto,
  EntitlementValue,
  PlanDto,
  ProductDto,
  PurchaseDto,
  ProviderPriceMappingDto,
  ServiceClientDto,
  ServiceIdentityDto
} from '@billing/types';
import { parseJson } from '../../db/knex.js';

export function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const numeric = Number(trimmed);
    if (trimmed && Number.isFinite(numeric)) return new Date(numeric).toISOString();
  }
  return new Date(String(value)).toISOString();
}

export function toProduct(row: any): ProductDto {
  return {
    id: row.id,
    productCode: row.product_code,
    name: row.name,
    description: row.description,
    defaultProvider: row.default_provider,
    enabled: Boolean(row.enabled),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function toPlan(row: any): PlanDto {
  return {
    id: row.id,
    productCode: row.product_code,
    planCode: row.plan_code,
    displayName: row.display_name,
    description: row.description,
    billingInterval: row.billing_interval,
    purchaseEntitlementPolicy: row.purchase_entitlement_policy ?? 'manual_review',
    disputeEntitlementPolicy: row.dispute_entitlement_policy ?? 'manual_review',
    public: Boolean(row.public),
    sortOrder: row.sort_order,
    enabled: Boolean(row.enabled),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function toEntitlement(row: any): EntitlementDto {
  const value = parseJson<EntitlementValue['value']>(row.value_json, null);
  return {
    id: row.id,
    productCode: row.product_code,
    planCode: row.plan_code,
    featureKey: row.feature_key,
    value: {
      type: row.value_type,
      value
    } as EntitlementValue,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function toEntitlementGrant(row: any): EntitlementDto {
  const value = parseJson<EntitlementValue['value']>(row.value_json, null);
  return {
    id: row.id,
    productCode: row.product_code,
    planCode: 'account_grant',
    featureKey: row.feature_key,
    value: {
      type: row.value_type,
      value
    } as EntitlementValue,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function toMapping(row: any): ProviderPriceMappingDto {
  return {
    id: row.id,
    productCode: row.product_code,
    planCode: row.plan_code,
    provider: row.provider,
    priceVariantCode: row.price_variant_code ?? 'default',
    providerProductId: row.provider_product_id,
    providerPriceId: row.provider_price_id,
    lookupKey: row.lookup_key,
    currency: row.currency ?? 'usd',
    unitAmount: row.unit_amount,
    active: Boolean(row.active),
    metadata: parseJson(row.metadata_json, {}),
    lastSyncedAt: row.last_synced_at ? toIso(row.last_synced_at) : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function toAccount(row: any): BillingAccountDto {
  return {
    id: row.id,
    productCode: row.product_code,
    externalAccountId: row.external_account_id,
    externalAccountType: row.external_account_type,
    email: row.email,
    displayName: row.display_name,
    deletedAt: row.deleted_at ? toIso(row.deleted_at) : null,
    contactDeletedAt: row.contact_deleted_at ? toIso(row.contact_deleted_at) : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function toPurchase(row: any): PurchaseDto {
  const metadata = parseJson<Record<string, unknown>>(row.metadata_json, {});
  return {
    id: row.id,
    billingAccountId: row.billing_account_id,
    productCode: row.product_code,
    planCode: row.plan_code,
    planDisplayName: row.plan_display_name ?? null,
    billingInterval: row.billing_interval ?? 'one_time',
    billingType: 'One-time payment',
    externalAccountId: row.external_account_id ?? null,
    externalAccountType: row.external_account_type ?? null,
    accountEmail: row.account_email ?? null,
    accountDisplayName: row.account_display_name ?? null,
    provider: row.provider,
    providerEnvironment: row.provider_environment ?? null,
    priceVariantCode: row.price_variant_code ?? metadata.price_variant_code ?? 'default',
    checkoutMode: row.checkout_mode ?? 'payment',
    providerCheckoutSessionId: row.provider_checkout_session_id,
    providerPaymentIntentId: row.provider_payment_intent_id,
    providerChargeId: row.provider_charge_id ?? null,
    status: row.status,
    amount: row.amount,
    refundedAmount: Number(row.refunded_amount ?? 0),
    disputedAmount: Number(row.disputed_amount ?? 0),
    refundStatus: row.refund_status ?? null,
    disputeStatus: row.dispute_status ?? null,
    currency: row.currency ?? 'usd',
    metadata,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function toPurchaseLifecycleEvent(row: any) {
  return {
    id: row.id,
    purchaseId: row.purchase_id,
    provider: row.provider,
    providerEventId: row.provider_event_id ?? null,
    providerObjectId: row.provider_object_id,
    lifecycleType: row.lifecycle_type,
    eventType: row.event_type,
    status: row.status,
    amount: row.amount,
    currency: row.currency ?? 'usd',
    productCode: row.product_code ?? null,
    planCode: row.plan_code ?? null,
    externalAccountId: row.external_account_id ?? null,
    accountEmail: row.account_email ?? null,
    metadata: parseJson(row.metadata_json, {}),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function toPaymentAttempt(row: any) {
  return {
    id: row.id,
    billingAccountId: row.billing_account_id ?? null,
    productCode: row.product_code ?? null,
    planCode: row.plan_code ?? null,
    provider: row.provider,
    providerInvoiceId: row.provider_invoice_id ?? null,
    providerPaymentIntentId: row.provider_payment_intent_id ?? null,
    providerSubscriptionId: row.provider_subscription_id ?? null,
    status: row.status,
    amountDue: row.amount_due ?? null,
    amountPaid: row.amount_paid ?? null,
    currency: row.currency ?? 'usd',
    failureReason: row.failure_reason ?? null,
    externalAccountId: row.external_account_id ?? null,
    accountEmail: row.account_email ?? null,
    metadata: parseJson(row.metadata_json, {}),
    attemptedAt: row.attempted_at ? toIso(row.attempted_at) : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function toCheckoutSession(row: any) {
  return {
    id: row.id,
    billingAccountId: row.billing_account_id,
    productCode: row.product_code,
    planCode: row.plan_code,
    provider: row.provider,
    priceVariantCode: row.price_variant_code ?? 'default',
    currency: row.currency ?? 'usd',
    checkoutMode: row.checkout_mode,
    providerSessionId: row.provider_session_id ?? null,
    status: row.status,
    expiresAt: row.expires_at ? toIso(row.expires_at) : null,
    expiredAt: row.expired_at ? toIso(row.expired_at) : null,
    externalAccountId: row.external_account_id ?? null,
    accountEmail: row.account_email ?? null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function toStatus(row: any, accountId: string): BillingStatusDto {
  const metadata = parseJson<Record<string, unknown>>(row.metadata_json, {});
  const pendingPlanCode = typeof metadata.pendingPlanCode === 'string' ? metadata.pendingPlanCode : null;
  const pendingProductId = typeof metadata.pendingProductId === 'string' ? metadata.pendingProductId : null;
  const pendingEffectiveDate = metadata.pendingEffectiveDate ? toIso(metadata.pendingEffectiveDate) : null;
  return {
    productCode: row.product_code,
    accountId,
    accountType: row.external_account_type,
    planCode: row.plan_code ?? null,
    subscriptionStatus: row.status ?? 'none',
    currentPeriodStart: row.current_period_start ? toIso(row.current_period_start) : null,
    currentPeriodEnd: row.current_period_end ? toIso(row.current_period_end) : null,
    cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
    provider: row.provider ?? null,
    pendingPlanCode,
    pendingProductId,
    pendingEffectiveDate
  };
}

export function toServiceClient(row: any): ServiceClientDto {
  return {
    id: row.id,
    clientId: row.client_id,
    productCode: row.product_code,
    allowedScopes: parseJson(row.allowed_scopes_json, []),
    enabled: Boolean(row.enabled),
    createdAt: toIso(row.created_at),
    rotatedAt: row.rotated_at ? toIso(row.rotated_at) : null
  };
}

export function toServiceIdentity(row: any): ServiceIdentityDto {
  return {
    id: row.id,
    issuer: row.issuer,
    externalClientId: row.external_client_id,
    externalSubject: row.external_subject,
    displayName: row.display_name,
    productCode: row.product_code,
    allowedScopes: parseJson(row.allowed_scopes_json, []),
    enabled: Boolean(row.enabled),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}
