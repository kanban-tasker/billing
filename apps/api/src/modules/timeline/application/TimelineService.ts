import { createHash } from 'node:crypto';
import type { ProviderEventExecutionContext } from '../../webhooks/domain/ProviderEventClaim.js';
import type { TimelineEventDto } from '@billing/types';
import { inject, injectable, optional } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { BillingActivityRepository } from '../../billing-activity/domain/BillingActivityRepository.js';
import type { TimelineRepository } from '../domain/TimelineRepository.js';
import type { TimelineEventInput, TimelineFilters } from './TimelineDtos.js';

@injectable()
export class TimelineService {
  constructor(
    @inject(TYPES.TimelineRepository) private readonly timeline: TimelineRepository,
    @inject(TYPES.BillingActivityRepository) @optional() private readonly activity?: BillingActivityRepository,
    @inject(TYPES.ProviderEventExecutionContext) @optional() private readonly eventContext?: ProviderEventExecutionContext
  ) {}

  async append(input: TimelineEventInput): Promise<TimelineEventDto> {
    const claim = this.eventContext?.current();
    if (claim && !input.deduplicationKey) {
      const identity = [claim.id, input.productCode, input.billingAccountId, input.category, input.eventType,
        input.providerResourceId, input.relatedResourceType, input.relatedResourceId];
      input = { ...input, deduplicationKey: 'provider-event:' + createHash('sha256').update(JSON.stringify(identity)).digest('hex') };
    }
    const event = await this.timeline.append(input);
    if (this.activity) {
      await this.activity.record({
        dedupeKey: buildActivityDedupeKey(input),
        productCode: input.productCode,
        billingAccountId: event.billingAccountId,
        externalAccountId: input.externalAccountId,
        provider: input.provider,
        activityType: categoryToActivityType(input.category),
        eventType: input.eventType,
        title: input.summary,
        summary: input.summary,
        status: input.eventType.includes('failed') ? 'failed' : 'processed',
        severity: input.severity,
        providerResourceId: input.providerResourceId,
        relatedResourceType: input.relatedResourceType,
        relatedResourceId: input.relatedResourceId,
        providerDashboardUrl: input.providerDashboardUrl,
        occurredAt: new Date(event.eventTime),
        metadata: input.metadata
      });
    }
    return event;
  }

  list(filters: TimelineFilters): Promise<TimelineEventDto[]> {
    return this.timeline.list(filters);
  }
}

function categoryToActivityType(category: string) {
  if (category === 'purchase') return 'payment';
  if (category === 'payment') return 'payment';
  if (category === 'refund') return 'refund';
  if (category === 'dispute') return 'dispute';
  if (category === 'subscription') return 'subscription';
  if (category === 'checkout') return 'checkout';
  if (category === 'reconciliation') return 'reconciliation';
  if (category === 'webhook') return 'webhook';
  return 'payment';
}

function buildActivityDedupeKey(input: TimelineEventInput): string {
  const resource = input.providerResourceId
    ?? (input.relatedResourceType && input.relatedResourceId !== undefined && input.relatedResourceId !== null
      ? `${input.relatedResourceType}:${String(input.relatedResourceId)}`
      : input.externalAccountId ?? input.summary);
  return [
    input.provider ?? 'billing',
    categoryToActivityType(input.category),
    input.eventType,
    resource
  ].map((part) => String(part).toLowerCase()).join(':');
}
