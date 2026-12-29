import { parseJson } from '../../../../db/knex.js';
import { toIso } from '../../../shared/mappers.js';
import type { UsageCreditGrantDto, UsageEventDto, UsageMeterDto, UsageOutboxDto, UsageDailySummaryDto } from '@billing/types';

export function toUsageMeter(row: Record<string, unknown>): UsageMeterDto {
  return {
    id: Number(row.id),
    meterCode: String(row.meter_code),
    displayName: String(row.display_name),
    unitName: String(row.unit_name),
    enabled: Boolean(row.enabled),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function toCreditGrant(row: Record<string, unknown>): UsageCreditGrantDto {
  return {
    id: Number(row.id),
    productCode: String(row.product_code),
    billingAccountId: Number(row.billing_account_id),
    externalAccountId: row.external_account_id ? String(row.external_account_id) : null,
    meterCode: String(row.meter_code),
    grantType: String(row.grant_type) as UsageCreditGrantDto['grantType'],
    sourceProvider: row.source_provider ? String(row.source_provider) as UsageCreditGrantDto['sourceProvider'] : null,
    sourceType: row.source_type ? String(row.source_type) : null,
    sourceId: row.source_id ? String(row.source_id) : null,
    originalAmount: Number(row.original_amount),
    remainingAmount: Number(row.remaining_amount),
    periodStart: row.period_start ? toIso(row.period_start) : null,
    periodEnd: row.period_end ? toIso(row.period_end) : null,
    expiresAt: row.expires_at ? toIso(row.expires_at) : null,
    status: String(row.status) as UsageCreditGrantDto['status'],
    metadata: parseJson(row.metadata_json, {}),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function toUsageEvent(row: Record<string, unknown>): UsageEventDto {
  return {
    id: String(row.usage_event_id),
    productCode: String(row.product_code),
    billingAccountId: Number(row.billing_account_id),
    externalAccountId: row.external_account_id ? String(row.external_account_id) : null,
    meterCode: String(row.meter_code),
    featureKey: String(row.feature_key),
    quantity: Number(row.quantity),
    source: String(row.source),
    providerRequestId: row.provider_request_id ? String(row.provider_request_id) : null,
    model: row.model ? String(row.model) : null,
    inputTokens: row.input_tokens === null || row.input_tokens === undefined ? null : Number(row.input_tokens),
    cachedInputTokens: row.cached_input_tokens === null || row.cached_input_tokens === undefined ? null : Number(row.cached_input_tokens),
    cacheWriteTokens: row.cache_write_tokens === null || row.cache_write_tokens === undefined ? null : Number(row.cache_write_tokens),
    outputTokens: row.output_tokens === null || row.output_tokens === undefined ? null : Number(row.output_tokens),
    pricingPolicyVersion: row.pricing_policy_version ? String(row.pricing_policy_version) : null,
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
    metadata: parseJson(row.metadata_json, {}),
    occurredAt: toIso(row.occurred_at),
    createdAt: toIso(row.created_at)
  };
}

export function toUsageOutbox(row: Record<string, unknown>): UsageOutboxDto {
  return {
    id: Number(row.id),
    usageEventId: String(row.usage_event_id),
    sink: String(row.sink) as UsageOutboxDto['sink'],
    status: String(row.status) as UsageOutboxDto['status'],
    attempts: Number(row.attempts),
    nextAttemptAt: row.next_attempt_at ? toIso(row.next_attempt_at) : null,
    exportedAt: row.exported_at ? toIso(row.exported_at) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

export function toDaily(row: Record<string, unknown>): UsageDailySummaryDto {
  return {
    date: String(row.summary_date),
    meterCode: String(row.meter_code),
    featureKey: row.feature_key ? String(row.feature_key) : null,
    quantity: Number(row.quantity),
    eventCount: Number(row.event_count)
  };
}
