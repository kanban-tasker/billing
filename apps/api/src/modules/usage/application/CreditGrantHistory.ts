import type { UsageCreditGrantDto } from './UsageDtos.js';
import type { BillingActivityInput } from '../../billing-activity/application/BillingActivityDtos.js';
import type { TimelineEventInput } from '../../timeline/application/TimelineDtos.js';

export function creditGrantActivity(grant: UsageCreditGrantDto): BillingActivityInput {
  return {
      productCode: grant.productCode,
      billingAccountId: grant.billingAccountId,
      externalAccountId: grant.externalAccountId,
      provider: grant.sourceProvider === 'admin' || grant.sourceProvider === 'promo' ? null : grant.sourceProvider,
      // This event describes the original allowance. A delivery retry can see
      // an already spent grant, and must leave the first snapshot intact.
      occurredAt: new Date(grant.createdAt),
      insertOnly: true,
      activityType: 'credit_grant',
      eventType: `credit_grant.${grant.grantType}`,
      title: `${grant.originalAmount} ${grant.meterCode} granted`,
      summary: `${grant.grantType.replace(/_/g, ' ')} credit grant created.`,
      status: grant.status,
      severity: 'info',
      amount: grant.originalAmount,
      currency: grant.meterCode,
      relatedResourceType: 'credit_grant',
      relatedResourceId: grant.id,
      metadata: grant
  };
}

export function creditGrantTimeline(grant: UsageCreditGrantDto): TimelineEventInput {
  return {
      productCode: grant.productCode,
      billingAccountId: grant.billingAccountId,
      externalAccountId: grant.externalAccountId,
      category: 'entitlement',
      eventType: `credit_grant.${grant.grantType}`,
      provider: grant.sourceProvider === 'admin' || grant.sourceProvider === 'promo' ? null : grant.sourceProvider,
      relatedResourceType: 'credit_grant',
      relatedResourceId: grant.id,
      summary: `${grant.originalAmount} ${grant.meterCode} granted.`,
      metadata: grant
  };
}
