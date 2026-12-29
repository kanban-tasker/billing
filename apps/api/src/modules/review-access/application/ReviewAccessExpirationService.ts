import type { BillingPlanAccessGrantDto } from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { LoggerService } from '../../../logging/LoggerService.js';
import type { BillingAccountRepository } from '../../accounts/domain/BillingAccountRepository.js';
import { ProductEventService } from '../../product-events/application/ProductEventService.js';
import { UsageService } from '../../usage/application/UsageService.js';
import type { ReviewAccessRepository } from '../domain/ReviewAccessRepository.js';

@injectable()
export class ReviewAccessExpirationService {
  constructor(
    @inject(TYPES.ReviewAccessRepository) private readonly reviewAccess: ReviewAccessRepository,
    @inject(TYPES.AccountRepository) private readonly accounts: BillingAccountRepository,
    @inject(TYPES.ProductEventService) private readonly productEvents: ProductEventService,
    @inject(TYPES.UsageService) private readonly usage: UsageService,
    @inject(TYPES.LoggerService) private readonly logger: LoggerService
  ) {}

  async processDue(now = new Date()): Promise<number> {
    const expired = await this.reviewAccess.expireDuePlanAccessGrants(now);
    for (const grant of expired) {
      await this.finalizeGrant(grant);
    }
    if (expired.length > 0) {
      this.logger.info('Expired complimentary plan access grants were reconciled.', {
        workerName: 'review-access-expiration',
        operation: 'expire-plan-access',
        outcome: 'success',
        itemCount: expired.length
      });
    }
    return expired.length;
  }

  async recoverGrant(grantId: number): Promise<void> {
    const grant = await this.reviewAccess.findPlanAccessGrant(grantId);
    if (!grant || !['expired', 'revoked'].includes(grant.status)) return;
    await this.finalizeGrant(grant);
  }

  private async finalizeGrant(grant: BillingPlanAccessGrantDto): Promise<void> {
    const outcome = grant.status === 'revoked' ? 'revoked' : 'expired';
    await this.usage.revokePlanAccessCredits({
      productCode: grant.productCode,
      billingAccountId: grant.billingAccountId,
      grantId: grant.id,
      reason: outcome === 'expired' ? 'grant_expired' : 'grant_revoked'
    });
    const account = await this.accounts.findById(grant.billingAccountId);
    if (!account) return;
    await this.productEvents.publish({
      productCode: grant.productCode,
      billingAccountId: grant.billingAccountId,
      eventType: 'plan_access.changed',
      idempotencyKey: `plan_access.${outcome}:${grant.id}:${grant.version}`,
      source: {
        provider: 'complimentary',
        resourceType: 'plan_access_grant',
        resourceId: String(grant.id)
      },
      payload: {
        accountId: String(account.external_account_id),
        planCode: grant.planCode,
        accessSource: 'complimentary',
        accessGrantType: grant.grantType,
        accessExpiresAt: grant.expiresAt,
        outcome
      }
    });
  }
}
