import { resolveEntitlements } from '@billing/core';
import type { EntitlementsDto } from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { MetricsService } from '../../../metrics/MetricsService.js';
import type { EntitlementGrantRepository } from '../../entitlement-grants/domain/EntitlementGrantRepository.js';
import { GetBillingStatusUseCase } from '../../subscriptions/application/GetBillingStatusUseCase.js';
import type { EntitlementRepository } from '../domain/EntitlementRepository.js';

@injectable()
export class ResolveEntitlementsUseCase {
  constructor(
    @inject(TYPES.GetBillingStatusUseCase) private readonly getBillingStatus: GetBillingStatusUseCase,
    @inject(TYPES.EntitlementRepository) private readonly entitlements: EntitlementRepository,
    @inject(TYPES.EntitlementGrantRepository) private readonly grants: EntitlementGrantRepository,
    @inject(TYPES.MetricsService) private readonly metrics: MetricsService
  ) {}

  async execute(productCode: string, accountId: string): Promise<EntitlementsDto> {
    const status = await this.getBillingStatus.execute(productCode, accountId);
    const effectivePlanCode = hasActivePaidSubscription(status.planCode, status.subscriptionStatus)
      ? status.planCode!
      : 'free';
    const entitlements = await this.entitlements.list(productCode, effectivePlanCode);
    const grantedEntitlements = await this.grants.listForExternalAccount(productCode, accountId);
    this.metrics.recordEntitlementCheck({ productCode, featureCount: entitlements.length + grantedEntitlements.length });
    return resolveEntitlements({
      productCode,
      accountId,
      accountType: status.accountType,
      planCode: effectivePlanCode,
      subscriptionStatus: status.subscriptionStatus,
      entitlements,
      grantedEntitlements
    });
  }
}

function hasActivePaidSubscription(planCode: string | null | undefined, subscriptionStatus: string): boolean {
  if (!planCode || planCode === 'free') {
    return false;
  }

  return subscriptionStatus === 'active' || subscriptionStatus === 'trialing';
}
