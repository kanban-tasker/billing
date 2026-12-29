import type { BillingAccountType, BillingStatusDto, SubscriptionStatus } from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { toStatus } from '../../shared/mappers.js';
import type { SubscriptionRepository } from '../domain/SubscriptionRepository.js';
import { parseProviderPeriodEnd } from '../domain/ProviderPeriod.js';
import { EffectiveAccessService } from '../../review-access/application/EffectiveAccessService.js';

const AccessGrantingStatuses = new Set<SubscriptionStatus>(['active', 'trialing']);

@injectable()
export class GetBillingStatusUseCase {
  constructor(
    @inject(TYPES.SubscriptionRepository) private readonly subscriptions: SubscriptionRepository,
    @inject(TYPES.EffectiveAccessService) private readonly effectiveAccess: EffectiveAccessService
  ) {}

  async execute(productCode: string, accountId: string): Promise<BillingStatusDto> {
    const row = await this.subscriptions.findStatusForAccount(productCode, accountId);
    if (!row) {
      return this.effectiveAccess.resolve({
        productCode,
        accountId,
        accountType: 'user',
        planCode: null,
        subscriptionStatus: 'none',
        currentPeriodStart: null,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        provider: null
      });
    }
    if (row.deleted_at) {
      return this.effectiveAccess.resolve({
        productCode,
        accountId,
        accountType: toAccountType(row.external_account_type),
        planCode: null,
        subscriptionStatus: 'canceled',
        currentPeriodStart: null,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        provider: null
      });
    }
    return this.effectiveAccess.resolve(toStatus(normalizeExpiredSubscription(row), accountId));
  }
}

function normalizeExpiredSubscription(row: Record<string, unknown>, now = new Date()): Record<string, unknown> {
  const status = typeof row.status === 'string' ? (row.status as SubscriptionStatus) : 'none';
  if (!AccessGrantingStatuses.has(status)) {
    return row;
  }

  const periodEnd = parseProviderPeriodEnd(row.current_period_end);
  if (!periodEnd) return row;
  if (periodEnd.getTime() > now.getTime()) return { ...row, current_period_end: periodEnd };

  return {
    ...row,
    current_period_end: periodEnd,
    status: 'canceled',
    cancel_at_period_end: false
  };
}

function toAccountType(value: unknown): BillingAccountType {
  return value === 'team' || value === 'organization' || value === 'workspace'
    ? value
    : 'user';
}
