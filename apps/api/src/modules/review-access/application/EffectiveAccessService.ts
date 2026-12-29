import type {
  BillingManagementMode,
  BillingPlanAccessGrantDto,
  BillingStatusDto,
  PlanDto
} from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { BillingAccountRepository } from '../../accounts/domain/BillingAccountRepository.js';
import type { PlanRepository } from '../../plans/domain/PlanRepository.js';
import type { ReviewAccessRepository } from '../domain/ReviewAccessRepository.js';

@injectable()
export class EffectiveAccessService {
  constructor(
    @inject(TYPES.ReviewAccessRepository) private readonly reviewAccess: ReviewAccessRepository,
    @inject(TYPES.AccountRepository) private readonly accounts: BillingAccountRepository,
    @inject(TYPES.PlanRepository) private readonly plans: PlanRepository
  ) {}

  async resolve(providerStatus: BillingStatusDto): Promise<BillingStatusDto> {
    const managementMode = providerManagementMode(providerStatus.provider);
    if (hasActiveProviderAccess(providerStatus)) {
      return {
        ...providerStatus,
        accessSource: 'provider_subscription',
        accessGrantType: null,
        accessExpiresAt: providerStatus.currentPeriodEnd,
        managementMode
      };
    }

    const account = await this.accounts.findRow(providerStatus.productCode, providerStatus.accountId);
    if (!account?.id) return freeStatus(providerStatus);

    const now = new Date();
    const schedule = await this.reviewAccess.listUnexpiredPlanAccessGrants(
      providerStatus.productCode,
      Number(account.id), now
    );
    const grants = schedule.filter(g => Date.parse(g.startsAt) <= now.getTime() && Date.parse(g.expiresAt) > now.getTime());
    if (grants.length === 0) return freeStatus(providerStatus);

    const plan = await this.highestPrecedencePlan(providerStatus.productCode, grants);
    const grant = grants.find((candidate) => candidate.planCode === plan.planCode) ?? grants[0]!;
    return {
      ...providerStatus,
      planCode: grant.planCode,
      subscriptionStatus: 'active',
      currentPeriodStart: grant.startsAt,
      currentPeriodEnd: grant.expiresAt,
      cancelAtPeriodEnd: false,
      provider: null,
      accessSource: 'complimentary',
      accessGrantType: grant.grantType,
      accessExpiresAt: continuousAccessEnd(grant, schedule),
      managementMode: 'complimentary'
    };
  }

  private async highestPrecedencePlan(productCode: string, grants: BillingPlanAccessGrantDto[]): Promise<PlanDto> {
    const catalog = await this.plans.list(productCode);
    const precedence = new Map(catalog.map((plan) => [plan.planCode, plan.sortOrder]));
    const selected = [...grants].sort((left, right) =>
      (precedence.get(right.planCode) ?? Number.MIN_SAFE_INTEGER) -
      (precedence.get(left.planCode) ?? Number.MIN_SAFE_INTEGER)
    )[0]!;
    return catalog.find((plan) => plan.planCode === selected.planCode) ?? {
      id: 0,
      productCode,
      planCode: selected.planCode,
      displayName: selected.planCode,
      description: null,
      billingInterval: 'month',
      purchaseEntitlementPolicy: 'manual_review',
      disputeEntitlementPolicy: 'manual_review',
      public: false,
      sortOrder: Number.MIN_SAFE_INTEGER,
      enabled: true,
      createdAt: selected.createdAt,
      updatedAt: selected.updatedAt
    };
  }
}

function hasActiveProviderAccess(status: BillingStatusDto): boolean {
  return Boolean(status.planCode && status.planCode !== 'free' &&
    (status.subscriptionStatus === 'active' || status.subscriptionStatus === 'trialing'));
}

function providerManagementMode(provider: BillingStatusDto['provider']): BillingManagementMode {
  switch (provider) {
    case 'stripe':
      return 'stripe';
    case 'apple':
      return 'app_store';
    case 'google_play':
      return 'play_store';
    default:
      return 'disabled';
  }
}

function freeStatus(status: BillingStatusDto): BillingStatusDto {
  return {
    ...status,
    planCode: status.planCode === 'free' ? 'free' : null,
    accessSource: 'free',
    accessGrantType: null,
    accessExpiresAt: null,
    managementMode: 'disabled'
  };
}

function continuousAccessEnd(current: BillingPlanAccessGrantDto, schedule: BillingPlanAccessGrantDto[]): string {
  let end = Date.parse(current.expiresAt);
  const samePlan = schedule.filter(grant => grant.planCode === current.planCode)
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  for (const grant of samePlan) {
    if (Date.parse(grant.startsAt) > end) break;
    end = Math.max(end, Date.parse(grant.expiresAt));
  }
  return new Date(end).toISOString();
}
