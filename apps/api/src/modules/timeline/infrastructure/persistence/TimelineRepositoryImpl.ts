import type { TimelineEventDto } from '@billing/types';
import { inject, injectable } from 'inversify';
import { parseJson } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import { toIso } from '../../../shared/mappers.js';
import type { TimelineEventInput, TimelineFilters } from '../../application/TimelineDtos.js';
import type { TimelineRepository } from '../../domain/TimelineRepository.js';
import { TimelineDao } from './TimelineDao.js';

function toTimelineEvent(row: any): TimelineEventDto {
  return {
    id: row.id,
    productCode: row.product_code,
    billingAccountId: row.billing_account_id ?? null,
    externalAccountId: row.external_account_id ?? null,
    eventTime: toIso(row.event_time),
    category: row.category,
    eventType: row.event_type,
    provider: row.provider ?? null,
    providerResourceId: row.provider_resource_id ?? null,
    relatedResourceType: row.related_resource_type ?? null,
    relatedResourceId: row.related_resource_id ?? null,
    providerDashboardUrl: row.provider_dashboard_url ?? null,
    severity: row.severity,
    summary: row.summary,
    metadata: parseJson(row.metadata_json, {}),
    createdAt: toIso(row.created_at)
  };
}

@injectable()
export class TimelineRepositoryImpl implements TimelineRepository {
  constructor(@inject(TYPES.TimelineDao) private readonly dao: TimelineDao) {}

  async append(input: TimelineEventInput): Promise<TimelineEventDto> {
    return toTimelineEvent(await this.dao.append(input));
  }

  async list(filters: TimelineFilters): Promise<TimelineEventDto[]> {
    return (await this.dao.list(filters)).map(toTimelineEvent);
  }
}
