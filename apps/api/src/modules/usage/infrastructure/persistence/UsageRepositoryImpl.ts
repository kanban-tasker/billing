import type { UsageExportClaim } from '../../domain/UsageExportClaim.js';
import type { ReserveUsageInput, CommitUsageInput, ReleaseUsageInput } from '../../domain/UsageLifecycle.js';
import type {
  CreateUsageMeterRequest,
  UsageCreditGrantDto,
  UsageEventDto,
  UsageGrantBreakdownDto,
  UsageGrantBucketDto,
  UsageMeterDto,
  UsageOutboxDto,
  UsageReserveResponse,
  UsageSummaryDto
} from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { toIso } from '../../../shared/mappers.js';
import { belongsToSubscription } from '../../domain/SubscriptionCreditSourceIdentity.js';
import { UsageSummaryTransitionError } from '../../domain/UsageSummaryTransitionError.js';
import type { UsageGrantInput } from '../../application/UsageDtos.js';
import type { UsageRepository } from '../../domain/UsageRepository.js';
import { UsageDao, mapUsageRows } from './UsageDao.js';

@injectable()
export class UsageRepositoryImpl implements UsageRepository {
  constructor(@inject(TYPES.UsageDao) private readonly dao: UsageDao) {}

  async listMeters(): Promise<UsageMeterDto[]> {
    return (await this.dao.listMeters()).map(mapUsageRows.toUsageMeter);
  }

  async upsertMeter(input: CreateUsageMeterRequest): Promise<UsageMeterDto> {
    return mapUsageRows.toUsageMeter(await this.dao.upsertMeter(input));
  }

  available(productCode: string, billingAccountId: number, meterCode: string): Promise<number> {
    return this.dao.available(productCode, billingAccountId, meterCode);
  }

  creditBalances(
    productCode: string,
    billingAccountId: number,
    meterCode: string
  ): Promise<{
    purchasedTopUpRemaining: number;
    totalRemaining: number;
  }> {
    return this.dao.creditBalances(productCode, billingAccountId, meterCode);
  }

  async grantCredits(input: UsageGrantInput): Promise<UsageCreditGrantDto> {
    return mapUsageRows.toCreditGrant(await this.dao.grantCredits(input));
  }

  revokeUnspentBySource(input: {
    productCode: string;
    billingAccountId: number;
    sourceProvider: string;
    sourceType: string;
    sourceId: string;
    reason: string;
  }): Promise<{ grantId: string | null; revokedAmount: number; consumedAmount: number; alreadyRevoked?: boolean }> {
    return this.dao.revokeUnspentBySource(input);
  }

  async reserve(input: ReserveUsageInput): Promise<UsageReserveResponse> {
    const row = await this.dao.reserve(input);
    return {
      reservationId: String(row.reservation_id),
      productCode: String(row.product_code),
      accountId: String(row.external_account_id),
      meterCode: String(row.meter_code),
      featureKey: String(row.feature_key),
      reservedQuantity: Number(row.reserved_quantity),
      expiresAt: toIso(row.expires_at),
      status: String(row.status) as UsageReserveResponse['status']
    };
  }

  async commit(input: CommitUsageInput): Promise<{ event: UsageEventDto; remainingQuantity: number }> {
    const result = await this.dao.commit(input);
    return { event: mapUsageRows.toUsageEvent(result.event), remainingQuantity: result.remainingQuantity };
  }

  release(input: ReleaseUsageInput): Promise<void> {
    return this.dao.release(input);
  }

  expireStale(now?: Date): Promise<number> {
    return this.dao.expireStale(now);
  }

  async summary(productCode: string, accountId: string, meterCode: string): Promise<UsageSummaryDto> {
    for (let attempt = 1; attempt <= SUMMARY_SNAPSHOT_MAX_ATTEMPTS; attempt += 1) {
      const result = await this.readSummary(productCode, accountId, meterCode);
      const grants = result.grants.map(mapUsageRows.toCreditGrant);
      if (!isCoherentSummarySnapshot(grants, result.activeSubscription, result.balance)) {
        if (attempt < SUMMARY_SNAPSHOT_MAX_ATTEMPTS) continue;
        throw new UsageSummaryTransitionError();
      }
      return {
        productCode,
        accountId,
        meterCode,
        periodStart: result.balance.periodStart ? result.balance.periodStart.toISOString() : null,
        periodEnd: result.balance.periodEnd ? result.balance.periodEnd.toISOString() : null,
        granted: result.balance.granted,
        used: result.balance.used,
        reserved: result.balance.reserved,
        remaining: result.balance.remaining,
        nextIncludedCreditExpiryAt: result.activeSubscription ? nextIncludedCreditExpiry(grants) : null,
        breakdown: summarizeGrantBreakdown(grants, result.activeSubscription),
        grants,
        recentEvents: result.events.map(mapUsageRows.toUsageEvent),
        daily: result.daily.map(mapUsageRows.toDaily)
      };
    }
    throw new UsageSummaryTransitionError();
  }

  private async readSummary(
    productCode: string,
    accountId: string,
    meterCode: string
  ): Promise<{
    grants: Record<string, unknown>[];
    events: Record<string, unknown>[];
    daily: Record<string, unknown>[];
    activeSubscription?: Record<string, unknown> | undefined;
    balance: {
      granted: number;
      used: number;
      reserved: number;
      remaining: number;
      periodStart?: Date | null;
      periodEnd?: Date | null;
    };
  }> {
    return this.dao.summary(productCode, accountId, meterCode) as Promise<{
      grants: Record<string, unknown>[];
      events: Record<string, unknown>[];
      daily: Record<string, unknown>[];
      activeSubscription?: Record<string, unknown> | undefined;
      balance: {
        granted: number;
        used: number;
        reserved: number;
        remaining: number;
        periodStart?: Date | null;
        periodEnd?: Date | null;
      };
    }>;
  }

  async listGrants(filters?: {
    productCode?: string | undefined;
    accountId?: string | undefined;
    meterCode?: string | undefined;
  }): Promise<UsageCreditGrantDto[]> {
    return (await this.dao.listGrants(filters)).map(mapUsageRows.toCreditGrant);
  }

  async listEvents(filters?: {
    productCode?: string | undefined;
    accountId?: string | undefined;
    meterCode?: string | undefined;
    featureKey?: string | undefined;
  }): Promise<UsageEventDto[]> {
    return (await this.dao.listEvents(filters)).map(mapUsageRows.toUsageEvent);
  }

  async listOutbox(filters?: { status?: string | undefined; sink?: string | undefined }): Promise<UsageOutboxDto[]> {
    return (await this.dao.listOutbox(filters)).map(mapUsageRows.toUsageOutbox);
  }

  retryOutbox(id: number): Promise<void> {
    return this.dao.retryOutbox(id).then(() => undefined);
  }

  async claimOutbox(sink: 'metronome', limit: number, owner: string): Promise<UsageExportClaim[]> {
    return (await this.dao.claimOutbox(sink, limit, owner)).map((row) => ({
      outbox: mapUsageRows.toUsageOutbox(row.outbox),
      event: mapUsageRows.toUsageEvent(row.event),
      claim: row.claim
    }));
  }

  renewOutbox(row: UsageExportClaim): Promise<boolean> {
    return this.dao.renewOutbox(row.outbox.id, row.claim);
  }

  markOutboxExported(row: UsageExportClaim): Promise<boolean> {
    return this.dao.markOutboxExported(row.outbox.id, row.claim);
  }

  markOutboxFailed(row: UsageExportClaim, error: unknown, retryable: boolean, nextAttemptAt?: Date): Promise<boolean> {
    return this.dao.markOutboxFailed(row.outbox.id, row.claim, error, retryable, nextAttemptAt);
  }
}

const SUMMARY_SNAPSHOT_MAX_ATTEMPTS = 3;

function isCoherentSummarySnapshot(
  grants: UsageCreditGrantDto[],
  activeSubscription: Record<string, unknown> | undefined,
  balance: { reserved: number; remaining: number }
): boolean {
  const spendableRemaining = grants
    .filter((grant) => grant.status === 'active' && hasGrantStarted(grant))
    .filter((grant) => activeSubscription || !isSubscriptionIncludedGrant(grant))
    .reduce((sum, grant) => sum + grant.remainingAmount, 0);
  return Math.max(0, spendableRemaining - Math.max(0, balance.reserved)) === Math.max(0, balance.remaining);
}

function hasGrantStarted(grant: UsageCreditGrantDto): boolean {
  if (grant.periodStart === null) return true;
  const start = dateKey(grant.periodStart);
  return start !== null && start <= Date.now();
}

function isSubscriptionIncludedGrant(grant: UsageCreditGrantDto): boolean {
  return grant.grantType === 'monthly_subscription' && grant.sourceType === 'subscription';
}

function summarizeGrantBreakdown(
  grants: UsageCreditGrantDto[],
  activeSubscription?: Record<string, unknown> | undefined
): UsageGrantBreakdownDto {
  const breakdown: UsageGrantBreakdownDto = {
    monthlyIncluded: emptyGrantBucket(),
    currentPeriodIncluded: emptyGrantBucket(),
    rolledOverIncluded: emptyGrantBucket(),
    purchasedTopUp: emptyGrantBucket(),
    promo: emptyGrantBucket(),
    adminGrant: emptyGrantBucket(),
    other: emptyGrantBucket(),
    totalActive: emptyGrantBucket()
  };

  for (const grant of grants) {
    if (grant.status !== 'active' || !hasGrantStarted(grant)) continue;
    addGrantToBucket(breakdown.totalActive, grant);
    addGrantToBucket(bucketForGrant(breakdown, grant), grant);
    if (grant.grantType === 'monthly_subscription') {
      addGrantToBucket(
        isCurrentPeriodGrant(grant, activeSubscription)
          ? breakdown.currentPeriodIncluded!
          : breakdown.rolledOverIncluded!,
        grant
      );
    }
  }

  return breakdown;
}

function isCurrentPeriodGrant(
  grant: UsageCreditGrantDto,
  activeSubscription?: Record<string, unknown> | undefined
): boolean {
  if (!activeSubscription || grant.grantType !== 'monthly_subscription') return false;
  const provider = stringValue(activeSubscription.provider);
  const subscriptionId = stringValue(activeSubscription.provider_subscription_id);
  if (
    !provider ||
    !subscriptionId ||
    !belongsToSubscription({
      provider,
      providerEnvironment: stringValue(activeSubscription.provider_environment),
      providerSubscriptionId: subscriptionId,
      sourceProvider: grant.sourceProvider,
      sourceId: grant.sourceId,
      metadata: isObject(grant.metadata) ? grant.metadata : {}
    })
  )
    return false;

  const activePeriodKey = currentPeriodKey(activeSubscription, provider);
  if (activePeriodKey) {
    const grantPeriodKey = stringValue(isObject(grant.metadata) ? grant.metadata.periodKey : null);
    return grantPeriodKey === activePeriodKey;
  }

  const currentStart = dateKey(activeSubscription.current_period_start);
  const currentEnd = dateKey(activeSubscription.current_period_end);
  const grantStart = dateKey(grant.periodStart);
  const grantEnd = dateKey(grant.periodEnd);
  if (currentStart && grantStart) return currentStart === grantStart;
  if (currentEnd && grantEnd) return currentEnd === grantEnd;
  return false;
}

function currentPeriodKey(activeSubscription: Record<string, unknown>, provider: string): string | null {
  const metadata = recordValue(activeSubscription.metadata_json);
  const explicitPeriodKey = stringValue(metadata.currentPeriodKey);
  if (explicitPeriodKey) return explicitPeriodKey;

  // Google Play keeps the initial purchase start time across accelerated and
  // ordinary renewals. Existing rows written before currentPeriodKey was
  // persisted still retain the latest hashed order identity here.
  return provider === 'google_play' ? stringValue(metadata.sourceTransactionId) : null;
}

function recordValue(value: unknown): Record<string, unknown> {
  if (isObject(value)) return value;
  if (typeof value !== 'string' || value.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function dateKey(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(typeof value === 'number' ? value : String(value));
  const timestamp = date.getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emptyGrantBucket(): UsageGrantBucketDto {
  return { grantCount: 0, originalAmount: 0, remainingAmount: 0 };
}

function addGrantToBucket(bucket: UsageGrantBucketDto, grant: UsageCreditGrantDto): void {
  bucket.grantCount += 1;
  bucket.originalAmount += grant.originalAmount;
  bucket.remainingAmount += grant.remainingAmount;
}

function bucketForGrant(breakdown: UsageGrantBreakdownDto, grant: UsageCreditGrantDto): UsageGrantBucketDto {
  if (grant.grantType === 'monthly_subscription') return breakdown.monthlyIncluded;
  if (grant.grantType === 'purchased_topup') return breakdown.purchasedTopUp;
  if (grant.grantType === 'promo') return breakdown.promo;
  if (grant.grantType === 'admin_grant') return breakdown.adminGrant;
  return breakdown.other;
}

function nextIncludedCreditExpiry(grants: UsageCreditGrantDto[]): string | null {
  const now = Date.now();
  let next = Infinity;
  for (const grant of grants) {
    if (!isSubscriptionIncludedGrant(grant) || grant.status !== 'active' || grant.remainingAmount <= 0 ||
        !grant.expiresAt || !hasGrantStarted(grant)) continue;
    const expiry = Date.parse(grant.expiresAt);
    if (expiry > now) next = Math.min(next, expiry);
  }
  return Number.isFinite(next) ? new Date(next).toISOString() : null;
}
