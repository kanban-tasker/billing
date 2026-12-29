import type { ProductEventDto, ProductEventDeliveryDto } from '@billing/types';
import type { ProductEventFilters, ProductEventDeliveryFilters } from '../../application/ProductEventAdminDtos.js';
import type { PublishProductEventInput, ProductEventSubscriber, StoredProductEvent, ProductEventDelivery } from '../../domain/ProductEventTypes.js';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { parseJson } from '../../../../db/knex.js';
import { toIso } from '../../../shared/mappers.js';
import type { ProductEventRepository } from '../../domain/ProductEventRepository.js';
import { ProductEventDao } from './ProductEventDao.js';

@injectable()
export class ProductEventRepositoryImpl implements ProductEventRepository {
  constructor(@inject(TYPES.ProductEventDao) private readonly dao: ProductEventDao) {}
  insertEventWithDeliveries(input: PublishProductEventInput, subscribers: ProductEventSubscriber[], maxAttempts: number): Promise<{ event: StoredProductEvent; created: boolean; deliveryCount: number }> {
    return this.dao.insertEventWithDeliveries(input, subscribers, maxAttempts);
  }
  async listEvents(filters?: ProductEventFilters): Promise<ProductEventDto[]> { return (await this.dao.listEvents(filters)).map(toProductEventDto); }
  async listDeliveries(filters?: ProductEventDeliveryFilters): Promise<ProductEventDeliveryDto[]> { return (await this.dao.listDeliveries(filters)).map(toProductEventDeliveryDto); }
  claimDueDeliveries(workerId: string, limit: number): Promise<ProductEventDelivery[]> { return this.dao.claimDueDeliveries(workerId, limit); }
  renew(delivery: ProductEventDelivery): Promise<boolean> { return this.dao.renew(delivery); }
  markDelivered(delivery: ProductEventDelivery): Promise<boolean> { return this.dao.markDelivered(delivery); }
  markFailed(delivery: ProductEventDelivery, error: unknown, nextAttemptAt: Date): Promise<boolean> { return this.dao.markFailed(delivery, error, nextAttemptAt); }
}

function toProductEventDto(row: Record<string, unknown>): ProductEventDto {
  return {
    id: Number(row.id),
    eventId: String(row.event_id),
    schemaVersion: Number(row.schema_version),
    productCode: String(row.product_code),
    billingAccountId: nullableNumber(row.billing_account_id),
    externalAccountId: String(row.external_account_id),
    eventType: String(row.event_type),
    idempotencyKey: String(row.idempotency_key),
    occurredAt: toIso(row.occurred_at),
    sourceProvider: String(row.source_provider),
    sourceResourceType: String(row.source_resource_type),
    sourceResourceId: String(row.source_resource_id),
    payload: parseJson(row.payload_json, {}),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    deliverySummary: {
      total: Number(row.delivery_total ?? 0),
      queued: Number(row.queued_count ?? 0),
      processing: Number(row.processing_count ?? 0),
      delivered: Number(row.delivered_count ?? 0),
      failed: Number(row.failed_count ?? 0)
    }
  };
}

function toProductEventDeliveryDto(row: Record<string, unknown>): ProductEventDeliveryDto {
  return {
    id: Number(row.id),
    productEventId: Number(row.product_event_id),
    eventId: String(row.event_id),
    schemaVersion: Number(row.schema_version),
    productCode: String(row.product_code),
    billingAccountId: nullableNumber(row.billing_account_id),
    externalAccountId: String(row.external_account_id),
    eventType: String(row.event_type),
    idempotencyKey: String(row.idempotency_key),
    occurredAt: toIso(row.occurred_at),
    sourceProvider: String(row.source_provider),
    sourceResourceType: String(row.source_resource_type),
    sourceResourceId: String(row.source_resource_id),
    payload: parseJson(row.payload_json, {}),
    subscriberKey: String(row.subscriber_key),
    subscriberUrl: String(row.subscriber_url),
    authMode: String(row.auth_mode),
    status: String(row.status),
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 0),
    nextAttemptAt: row.next_attempt_at ? toIso(row.next_attempt_at) : null,
    lockedAt: row.locked_at ? toIso(row.locked_at) : null,
    lockedBy: nullableString(row.locked_by),
    deliveredAt: row.delivered_at ? toIso(row.delivered_at) : null,
    lastError: nullableString(row.last_error),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}
