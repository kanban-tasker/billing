import type { BillingActivityDto } from '@billing/types';
import { inject, injectable } from 'inversify';
import { parseJson } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import { toIso } from '../../../shared/mappers.js';
import type { BillingActivityRepository } from '../../domain/BillingActivityRepository.js';
import type { BillingActivityFilters, BillingActivityInput } from '../../application/BillingActivityDtos.js';
import { BillingActivityDao } from './BillingActivityDao.js';

@injectable()
export class BillingActivityRepositoryImpl implements BillingActivityRepository {
  constructor(@inject(TYPES.BillingActivityDao) private readonly dao: BillingActivityDao) {}

  record(input: BillingActivityInput): Promise<BillingActivityDto> {
    return this.dao.record({ ...input, dedupeKey: input.dedupeKey ?? buildDedupeKey(input) }).then(toBillingActivity);
  }

  async list(filters: BillingActivityFilters): Promise<BillingActivityDto[]> {
    return (await this.dao.list(filters)).map(toBillingActivity);
  }
}

function buildDedupeKey(input: BillingActivityInput): string {
  const resource = input.providerResourceId
    ?? (input.relatedResourceType && input.relatedResourceId !== undefined && input.relatedResourceId !== null
      ? `${input.relatedResourceType}:${String(input.relatedResourceId)}`
      : input.externalAccountId ?? input.title);
  return [
    input.provider ?? 'billing',
    input.activityType,
    input.eventType,
    resource
  ].map((part) => String(part).toLowerCase()).join(':');
}

function toBillingActivity(row: Record<string, unknown>): BillingActivityDto {
  return {
    id: Number(row.id),
    dedupeKey: String(row.dedupe_key),
    productCode: row.product_code ? String(row.product_code) : null,
    billingAccountId: row.billing_account_id === null || row.billing_account_id === undefined ? null : Number(row.billing_account_id),
    externalAccountId: nullableAccountId(row.resolved_external_account_id ?? row.external_account_id),
    planCode: row.plan_code ? String(row.plan_code) : null,
    provider: row.provider ? row.provider as BillingActivityDto['provider'] : null,
    activityType: row.activity_type as BillingActivityDto['activityType'],
    eventType: String(row.event_type),
    title: String(row.title),
    summary: row.summary ? String(row.summary) : null,
    status: String(row.status),
    severity: row.severity as BillingActivityDto['severity'],
    amount: row.amount === null || row.amount === undefined ? null : Number(row.amount),
    currency: row.currency ? String(row.currency) : null,
    providerResourceId: row.provider_resource_id ? String(row.provider_resource_id) : null,
    relatedResourceType: row.related_resource_type ? String(row.related_resource_type) : null,
    relatedResourceId: row.related_resource_id ? String(row.related_resource_id) : null,
    providerDashboardUrl: row.provider_dashboard_url ? String(row.provider_dashboard_url) : null,
    occurredAt: toIso(row.occurred_at),
    metadata: parseJson(row.metadata_json, {}),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

function nullableAccountId(value: unknown): string | null {
  return value === null || value === undefined || value === '' ? null : String(value);
}
