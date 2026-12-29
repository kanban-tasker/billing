import { creditGrantActivity, creditGrantTimeline } from './CreditGrantHistory.js';
import type {
  CreateUsageGrantRequest,
  CreateUsageMeterRequest,
  EntitlementDto,
  UsageCommitRequest,
  UsageCommitResponse,
  UsageQuoteRequest,
  UsageQuoteResponse,
  UsageReleaseRequest,
  UsageReserveRequest,
  UsageReserveResponse
} from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { badRequest, conflict, notFound } from '../../../http/errors.js';
import type { BillingAccountRepository } from '../../accounts/domain/BillingAccountRepository.js';
import type { EntitlementRepository } from '../../entitlements/domain/EntitlementRepository.js';
import { BillingActivityService } from '../../billing-activity/application/BillingActivityService.js';
import { TimelineService } from '../../timeline/application/TimelineService.js';
import type { UsageRepository } from '../domain/UsageRepository.js';
import { subscriptionCreditSourceId } from '../domain/SubscriptionCreditSourceIdentity.js';
import type { UsageGrantInput } from './UsageDtos.js';
import { includedCreditRolloverMetadata } from '../domain/IncludedCreditRolloverPolicy.js';
import type { UsageOptions } from './UsageOptions.js';

interface SubscriptionAllowanceInput {
  productCode: string;
  planCode: string;
  billingAccountId: number;
  provider: string;
  providerSubscriptionId: string;
  providerEnvironment: string;
  periodStart?: Date | null | undefined;
  periodEnd?: Date | null | undefined;
  periodKey?: string | null | undefined;
}

@injectable()
export class UsageService {
  constructor(
    @inject(TYPES.UsageRepository) private readonly usage: UsageRepository,
    @inject(TYPES.AccountRepository) private readonly accounts: BillingAccountRepository,
    @inject(TYPES.EntitlementRepository) private readonly entitlements: EntitlementRepository,
    @inject(TYPES.BillingActivityService) private readonly activity: BillingActivityService,
    @inject(TYPES.TimelineService) private readonly timeline: TimelineService,
    @inject(TYPES.UsageOptions) private readonly options: UsageOptions
  ) {}

  listMeters() {
    return this.usage.listMeters();
  }

  upsertMeter(input: CreateUsageMeterRequest) {
    validateMeterCode(input.meterCode);
    return this.usage.upsertMeter(input);
  }

  async quote(productCode: string, input: UsageQuoteRequest): Promise<UsageQuoteResponse> {
    const meterCode = input.meterCode ?? this.options.defaultMeter;
    const quantity = estimateQuantity(input);
    const account = await this.accounts.findRow(productCode, input.accountId);
    const available = account?.id ? await this.usage.available(productCode, Number(account.id), meterCode) : 0;
    return {
      productCode,
      accountId: input.accountId,
      meterCode,
      featureKey: input.featureKey,
      estimatedQuantity: quantity,
      availableQuantity: available,
      allowed: available >= quantity,
      insufficientQuantity: Math.max(0, quantity - available)
    };
  }

  async reserve(productCode: string, input: UsageReserveRequest): Promise<UsageReserveResponse> {
    if (!this.options.enabled) {
      const expiresAt = new Date(Date.now() + 60_000);
      return {
        reservationId: `disabled:${input.idempotencyKey}`,
        productCode,
        accountId: input.accountId,
        meterCode: input.meterCode ?? this.options.defaultMeter,
        featureKey: input.featureKey,
        reservedQuantity: 0,
        expiresAt: expiresAt.toISOString(),
        status: 'reserved'
      };
    }
    const account = await this.accounts.findRow(productCode, input.accountId);

    if (!account?.id)
      conflict('No active usage credits are available for this billing account.', 'usage_account_no_credits');

    const meterCode = input.meterCode ?? this.options.defaultMeter;
    const quantity = estimateQuantity(input);
    const ttlSeconds = input.ttlSeconds ?? this.options.reservationTtlSeconds;
    return this.usage.reserve({
      ...input,
      productCode,
      billingAccountId: Number(account.id),
      externalAccountId: input.accountId,
      meterCode,
      quantity,
      expiresAt: new Date(Date.now() + ttlSeconds * 1000)
    });
  }

  async commit(input: UsageCommitRequest & { productCode?: string | undefined; accountId?: string | undefined }): Promise<UsageCommitResponse> {
    if (input.reservationId.startsWith('disabled:')) {
      return {
        usageEventId: input.reservationId.replace('disabled:', 'disabled_usage:'),
        reservationId: input.reservationId,
        committedQuantity: 0,
        remainingQuantity: Number.MAX_SAFE_INTEGER
      };
    }
    const result = await this.usage.commit(input);
    await this.activity.record({
      productCode: result.event.productCode,
      billingAccountId: result.event.billingAccountId,
      externalAccountId: result.event.externalAccountId,
      activityType: 'usage',
      eventType: 'usage.committed',
      title: `Usage committed: ${result.event.featureKey}`,
      summary: `${result.event.quantity} ${result.event.meterCode} used.`,
      status: 'processed',
      severity: 'info',
      amount: result.event.quantity,
      currency: result.event.meterCode,
      relatedResourceType: 'usage_event',
      relatedResourceId: result.event.id,
      metadata: result.event
    });
    return {
      usageEventId: result.event.id,
      reservationId: input.reservationId,
      committedQuantity: result.event.quantity,
      remainingQuantity: result.remainingQuantity
    };
  }

  async release(input: UsageReleaseRequest & { productCode?: string | undefined; accountId?: string | undefined }): Promise<void> {
    if (input.reservationId.startsWith('disabled:')) return;
    await this.usage.release(input);
  }

  async expireStaleReservations(): Promise<number> {
    return this.usage.expireStale();
  }

  summary(productCode: string, accountId: string, meterCode = this.options.defaultMeter) {
    return this.usage.summary(productCode, accountId, meterCode);
  }

  creditBalances(productCode: string, billingAccountId: number, meterCode = this.options.defaultMeter) {
    return this.usage.creditBalances(productCode, billingAccountId, meterCode);
  }

  listGrants(filters: { productCode?: string | undefined; accountId?: string | undefined; meterCode?: string | undefined }) {
    return this.usage.listGrants(filters);
  }

  listEvents(filters: { productCode?: string | undefined; accountId?: string | undefined; meterCode?: string | undefined; featureKey?: string | undefined }) {
    return this.usage.listEvents(filters);
  }

  listOutbox(filters: { status?: string | undefined; sink?: string | undefined }) {
    return this.usage.listOutbox(filters);
  }

  retryOutbox(id: number) {
    return this.usage.retryOutbox(id);
  }

  async grantToAccount(productCode: string, accountId: string, input: CreateUsageGrantRequest) {
    const account = await this.accounts.findRow(productCode, accountId);
    if (!account?.id) notFound('Billing account was not found.');
    return this.grantCredits({
      productCode,
      billingAccountId: Number(account.id),
      meterCode: input.meterCode ?? this.options.defaultMeter,
      grantType: input.grantType,
      amount: input.amount,
      sourceProvider: input.grantType === 'promo' ? 'promo' : 'admin',
      sourceType: input.sourceType ?? 'admin',
      sourceId: input.sourceId ?? `admin:${Date.now()}`,
      periodStart: input.periodStart ? new Date(input.periodStart) : null,
      periodEnd: input.periodEnd ? new Date(input.periodEnd) : null,
      expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
      metadata: input.metadata
    });
  }

  async grantSubscriptionCredits(input: SubscriptionAllowanceInput): Promise<void> {
    const grant = await this.prepareSubscriptionCredits(input);
    if (grant) await this.grantCredits(grant);
  }

  async prepareSubscriptionCredits(input: SubscriptionAllowanceInput): Promise<UsageGrantInput | null> {
    // Derive both properties from the same plan snapshot. Never cache across purchases.
    const entitlements = await this.entitlements.list(input.productCode, input.planCode);
    const amount = creditAmount(entitlements, 'monthly');
    if (amount <= 0) return null;
    const rolloverEnabled = entitlements.find(item => item.featureKey === 'usage.ai_credits.rollover')?.value.value === true;
    const periodKey = input.periodKey ?? input.periodStart?.toISOString() ?? 'current';
    return {
      productCode: input.productCode,
      billingAccountId: input.billingAccountId,
      meterCode: this.options.defaultMeter,
      grantType: 'monthly_subscription',
      amount,
      sourceProvider: input.provider as never,
      sourceType: 'subscription',
      sourceId: subscriptionCreditSourceId({
        provider: input.provider,
        providerEnvironment: input.providerEnvironment,
        providerSubscriptionId: input.providerSubscriptionId,
        periodKey
      }),
      periodStart: input.periodStart ?? null,
      periodEnd: input.periodEnd ?? null,
      expiresAt: rolloverEnabled ? null : input.periodEnd ?? null,
      usePeriodEndAsExpiry: !rolloverEnabled,
      metadata: {
        ...input,
        periodKey,
        ...includedCreditRolloverMetadata(rolloverEnabled)
      }
    };
  }

  async grantPurchaseCredits(input: { productCode: string; planCode: string; billingAccountId: number; provider: string; providerEnvironment?: string | undefined; purchaseId: number; providerObjectId: string; expiresAt?: Date | undefined }) {
    const credit = await this.preparePurchaseCredits(input);
    return credit ? this.grantCredits(credit) : null;
  }

  async preparePurchaseCredits(input: { productCode: string; planCode: string; billingAccountId: number; provider: string; providerEnvironment?: string | undefined; providerObjectId: string; expiresAt?: Date | undefined }): Promise<UsageGrantInput | null> {
    const amount = await this.planCreditAmount(input.productCode, input.planCode, 'topup');
    if (amount <= 0) return null;
    return {
      productCode: input.productCode,
      billingAccountId: input.billingAccountId,
      meterCode: this.options.defaultMeter,
      grantType: 'purchased_topup',
      amount,
      sourceProvider: input.provider as never,
      sourceType: 'purchase',
      sourceId: `${input.provider}:${input.providerEnvironment ?? 'default'}:${input.providerObjectId}`,
      expiresAt: input.expiresAt ?? null,
      metadata: input
    };
  }

  async grantPlanAccessCredits(input: {
    productCode: string;
    planCode: string;
    billingAccountId: number;
    grantId: number;
    startsAt: Date;
    expiresAt: Date;
  }): Promise<void> {
    const amount = await this.planCreditAmount(input.productCode, input.planCode, 'monthly');
    if (amount <= 0) return;
    await this.grantCredits({
      productCode: input.productCode,
      billingAccountId: input.billingAccountId,
      meterCode: this.options.defaultMeter,
      grantType: 'admin_grant',
      amount,
      sourceProvider: 'admin',
      sourceType: 'plan_access_grant',
      sourceId: String(input.grantId),
      periodStart: input.startsAt,
      periodEnd: input.expiresAt,
      expiresAt: input.expiresAt,
      metadata: {
        planCode: input.planCode,
        accessGrantId: input.grantId
      }
    });
  }

  revokeUnspentSubscriptionCredits(input: {
    productCode: string;
    billingAccountId: number;
    provider: string;
    providerEnvironment: string;
    providerSubscriptionId: string;
    periodKey: string;
    reason: string;
  }): Promise<{ grantId: string | null; revokedAmount: number; consumedAmount: number; alreadyRevoked?: boolean }> {
    return this.usage.revokeUnspentBySource({
      productCode: input.productCode,
      billingAccountId: input.billingAccountId,
      sourceProvider: input.provider,
      sourceType: 'subscription',
      sourceId: subscriptionCreditSourceId(input),
      reason: input.reason
    });
  }

  revokePlanAccessCredits(input: {
    productCode: string;
    billingAccountId: number;
    grantId: number;
    reason: string;
  }): Promise<{ grantId: string | null; revokedAmount: number; consumedAmount: number; alreadyRevoked?: boolean }> {
    return this.usage.revokeUnspentBySource({
      productCode: input.productCode,
      billingAccountId: input.billingAccountId,
      sourceProvider: 'admin',
      sourceType: 'plan_access_grant',
      sourceId: String(input.grantId),
      reason: input.reason
    });
  }

  configuredPurchaseCreditAmount(productCode: string, planCode: string): Promise<number> {
    return this.planCreditAmount(productCode, planCode, 'topup');
  }

  async revokeUnspentPurchaseCredits(input: {
    productCode: string;
    billingAccountId: number;
    provider: string;
    providerEnvironment?: string | undefined;
    providerObjectId: string;
    reason: string;
  }): Promise<{ grantId: string | null; revokedAmount: number; consumedAmount: number; alreadyRevoked?: boolean }> {
    const result = await this.usage.revokeUnspentBySource({
      productCode: input.productCode,
      billingAccountId: input.billingAccountId,
      sourceProvider: input.provider,
      sourceType: 'purchase',
      sourceId: `${input.provider}:${input.providerEnvironment ?? 'default'}:${input.providerObjectId}`,
      reason: input.reason
    });
    if (!result.grantId || result.alreadyRevoked) return result;
    await this.activity.record({
      productCode: input.productCode,
      billingAccountId: input.billingAccountId,
      provider: input.provider as never,
      activityType: 'credit_grant',
      eventType: 'credit_grant.revoked',
      title: `${result.revokedAmount} credits revoked`,
      summary: result.consumedAmount > 0
        ? `${result.consumedAmount} credits had already been consumed and require operator review.`
        : input.reason,
      status: result.consumedAmount > 0 ? 'manual_review' : 'processed',
      severity: result.consumedAmount > 0 ? 'warning' : 'info',
      amount: result.revokedAmount,
      currency: this.options.defaultMeter,
      relatedResourceType: 'credit_grant',
      relatedResourceId: result.grantId,
      metadata: { ...input, ...result }
    });
    return result;
  }

  private async grantCredits(input: UsageGrantInput) {
    if (input.amount <= 0) badRequest('Credit grant amount must be positive.');
    const grant = await this.usage.grantCredits(input);
    await this.activity.record(creditGrantActivity(grant));
    await this.timeline.append(creditGrantTimeline(grant));
    return grant;
  }

  private async planCreditAmount(productCode: string, planCode: string, kind: 'monthly' | 'topup'): Promise<number> {
    return creditAmount(await this.entitlements.list(productCode, planCode), kind);
  }
}

function creditAmount(entitlements: EntitlementDto[], kind: 'monthly' | 'topup'): number {
  const candidates = kind === 'monthly'
    ? ['usage.ai_credits.monthly', 'ai_credits_monthly', 'ai_credits']
    : ['usage.ai_credits.topup', 'ai_credits_topup', 'ai_credits'];
  for (const key of candidates) {
    const entitlement = entitlements.find((item) => item.featureKey === key);
    const value = entitlement?.value.value;
    if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  }
  return 0;
}

function estimateQuantity(input: UsageQuoteRequest): number {
  if (typeof input.quantity === 'number' && Number.isFinite(input.quantity)) {
    return Math.max(1, Math.ceil(input.quantity));
  }

  const base = 1;
  const contextUnits = input.estimatedInputTokens ? Math.ceil(input.estimatedInputTokens / 10_000) : 0;
  const outputUnits = input.estimatedOutputTokens ? Math.ceil(input.estimatedOutputTokens / 10_000) : 0;
  return Math.max(1, Math.ceil(base + contextUnits + outputUnits));
}

function validateMeterCode(meterCode: string): void {
  if (!/^[a-z0-9_]{2,120}$/.test(meterCode)) badRequest('Meter code must be lowercase letters, numbers, or underscores.');
}
