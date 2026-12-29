import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { safeErrorMetadata } from '../../../../telemetry/SafeTelemetry.js';
import { randomUUID } from 'node:crypto';
import { inject, injectable } from 'inversify';
import type { Knex } from 'knex';
import { parseJson, stringifyJson } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import type { ProductEventDeliveryFilters, ProductEventFilters } from '../../application/ProductEventAdminDtos.js';
import {
  PRODUCT_EVENT_SCHEMA_VERSION,
  type ProductEventDelivery,
  type ProductEventSubscriber,
  type PublishProductEventInput,
  type StoredProductEvent
} from '../../domain/ProductEventTypes.js';

@injectable()
export class ProductEventDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  async listEvents(filters: ProductEventFilters = {}): Promise<Array<Record<string, unknown>>> {
    const summary = this.db('billing_product_event_deliveries')
      .select('product_event_id')
      .count({ delivery_total: '*' })
      .sum({ queued_count: this.db.raw("case when status = 'queued' then 1 else 0 end") })
      .sum({ processing_count: this.db.raw("case when status = 'processing' then 1 else 0 end") })
      .sum({ delivered_count: this.db.raw("case when status = 'delivered' then 1 else 0 end") })
      .sum({ failed_count: this.db.raw("case when status = 'failed' then 1 else 0 end") })
      .groupBy('product_event_id')
      .as('ds');

    const query = this.db('billing_product_events as e')
      .leftJoin(summary, 'ds.product_event_id', 'e.id')
      .select(
        'e.*',
        this.db.raw('coalesce(ds.delivery_total, 0) as delivery_total'),
        this.db.raw('coalesce(ds.queued_count, 0) as queued_count'),
        this.db.raw('coalesce(ds.processing_count, 0) as processing_count'),
        this.db.raw('coalesce(ds.delivered_count, 0) as delivered_count'),
        this.db.raw('coalesce(ds.failed_count, 0) as failed_count')
      );

    applyEventFilters(query, filters);
    return query.orderBy('e.occurred_at', 'desc').limit(normalizeLimit(filters.limit));
  }

  async listDeliveries(filters: ProductEventDeliveryFilters = {}): Promise<Array<Record<string, unknown>>> {
    const query = this.db('billing_product_event_deliveries as d')
      .join('billing_product_events as e', 'e.id', 'd.product_event_id')
      .select(
        'd.*',
        'e.event_id',
        'e.schema_version',
        'e.product_code',
        'e.billing_account_id',
        'e.external_account_id',
        'e.event_type',
        'e.idempotency_key',
        'e.occurred_at',
        'e.source_provider',
        'e.source_resource_type',
        'e.source_resource_id',
        'e.payload_json'
      );

    applyEventFilters(query, filters);
    if (filters.productEventId !== undefined) query.where('d.product_event_id', filters.productEventId);
    if (filters.subscriberKey) query.where('d.subscriber_key', filters.subscriberKey);
    if (filters.status) query.where('d.status', filters.status);

    return query.orderBy('d.updated_at', 'desc').limit(normalizeLimit(filters.limit));
  }

  async insertEventWithDeliveries(
    input: PublishProductEventInput,
    subscribers: ProductEventSubscriber[],
    maxAttempts: number
  ): Promise<{ event: StoredProductEvent; created: boolean; deliveryCount: number }> {
    return this.db.transaction((transaction) =>
      this.insertEventWithDeliveriesInTransaction(transaction, input, subscribers, maxAttempts));
  }

  async insertEventWithDeliveriesInTransaction(
    transaction: Knex.Transaction,
    input: PublishProductEventInput,
    subscribers: ProductEventSubscriber[],
    maxAttempts: number
  ): Promise<{ event: StoredProductEvent; created: boolean; deliveryCount: number }> {
    const account = await transaction('billing_accounts').where({ id: input.billingAccountId, product_code: input.productCode }).first();
    if (!account) {
      throw new Error(`Billing account ${input.billingAccountId} was not found for product event.`);
    }

    const now = new Date();
    const row = {
      event_id: randomUUID(),
      schema_version: PRODUCT_EVENT_SCHEMA_VERSION,
      product_code: input.productCode,
      billing_account_id: input.billingAccountId,
      external_account_id: String(account.external_account_id),
      event_type: input.eventType,
      idempotency_key: input.idempotencyKey,
      occurred_at: input.occurredAt ?? now,
      source_provider: input.source.provider,
      source_resource_type: input.source.resourceType,
      source_resource_id: input.source.resourceId,
      payload_json: stringifyJson(input.payload),
      created_at: now,
      updated_at: now
    };

    await transaction('billing_product_events')
      .insert(row)
      .onConflict('idempotency_key')
      .ignore();
    const stored = await transaction('billing_product_events')
      .where({ idempotency_key: input.idempotencyKey })
      .first();
    if (!stored) {
      throw new Error(`Product event ${input.idempotencyKey} was not found after its idempotent insert.`);
    }
    const eventId = Number(stored.id);
    const created = String(stored.event_id) === row.event_id;

    let deliveryCount = 0;
    if (created) {
      for (const subscriber of subscribers) {
        await transaction('billing_product_event_deliveries').insert({
          product_event_id: eventId,
          subscriber_key: subscriber.key,
          subscriber_url: subscriber.url,
          auth_mode: subscriber.authMode,
          status: 'queued',
          attempts: 0,
          max_attempts: maxAttempts,
          next_attempt_at: now,
          created_at: now,
          updated_at: now
        }).onConflict(['product_event_id', 'subscriber_key']).ignore();
        deliveryCount += 1;
      }
    }

    const event = await this.findEventById(eventId, transaction);
    if (!event) throw new Error(`Product event ${eventId} was not found after insert.`);
    return { event, created, deliveryCount };
  }

  async claimDueDeliveries(workerId: string, limit: number): Promise<ProductEventDelivery[]> {
    return this.db.transaction(async trx => {
      const leases = new WorkLeaseDao(trx);
      const now = await leases.now();
      const query = trx('billing_product_event_deliveries').where(builder => {
        builder.where(queued => { queued.where({ status: 'queued' }).where('next_attempt_at', '<=', now); })
          .orWhere(processing => { processing.where({ status: 'processing' }).where(expired => { expired.where('locked_until', '<=', now).orWhere(legacy => { legacy.whereNull('locked_until').where('locked_at', '<=', new Date(now.getTime() - 5 * 60_000)); }); }); });
      }).orderBy('next_attempt_at').orderBy('id').limit(limit);
      if (!String(trx.client.config.client).includes('sqlite')) query.forUpdate().skipLocked();
      const claimed: ProductEventDelivery[] = [];
      for (const row of await query) {
        if (Number(row.attempts) >= Number(row.max_attempts)) {
          await trx('billing_product_event_deliveries').where({ id: row.id }).update({ status: 'failed', claim_token: null, locked_until: null, locked_by: null, locked_at: null, updated_at: now, last_error: 'Processing attempts exhausted.' });
          continue;
        }
        const claim = await leases.issue(workerId);
        await trx('billing_product_event_deliveries').where({ id: row.id }).update({ status: 'processing',
          claim_token: claim.token, locked_until: claim.expiresAt, locked_by: workerId, locked_at: now,
          attempts: trx.raw('attempts + 1'), updated_at: now });
        const delivery = await new ProductEventDao(trx).findDeliveryById(Number(row.id));
        if (delivery) claimed.push(delivery);
      }
      return claimed;
    });
  }

  renew(delivery: ProductEventDelivery): Promise<boolean> {
    return new WorkLeaseDao(this.db).renew('billing_product_event_deliveries', { id: delivery.id }, delivery.claim);
  }

  async markDelivered(delivery: ProductEventDelivery): Promise<boolean> {
    return (await this.owned(delivery).update({ status: 'delivered', delivered_at: this.db.fn.now(),
      claim_token: null, locked_until: null, locked_at: null, locked_by: null, last_error: null, updated_at: this.db.fn.now() })) > 0;
  }

  async markFailed(delivery: ProductEventDelivery, error: unknown, nextAttemptAt: Date): Promise<boolean> {
    return (await this.owned(delivery).update({ status: delivery.attempts >= delivery.maxAttempts ? 'failed' : 'queued',
      next_attempt_at: nextAttemptAt, claim_token: null, locked_until: null, locked_at: null, locked_by: null,
      last_error: JSON.stringify(safeErrorMetadata(error)), updated_at: this.db.fn.now() })) > 0;
  }

  private owned(delivery: ProductEventDelivery) {
    return new WorkLeaseDao(this.db).owned('billing_product_event_deliveries', { id: delivery.id }, delivery.claim);
  }

  private async findDeliveryById(id: number): Promise<ProductEventDelivery | null> {
    const row = await this.db('billing_product_event_deliveries as d')
      .join('billing_product_events as e', 'e.id', 'd.product_event_id')
      .select(
        'd.*',
        'e.event_id',
        'e.schema_version',
        'e.product_code',
        'e.billing_account_id',
        'e.external_account_id',
        'e.event_type',
        'e.idempotency_key',
        'e.occurred_at',
        'e.source_provider',
        'e.source_resource_type',
        'e.source_resource_id',
        'e.payload_json'
      )
      .where('d.id', id)
      .first();
    return row ? toDelivery(row) : null;
  }

  private async findEventById(id: number, executor: Knex | Knex.Transaction = this.db): Promise<StoredProductEvent | null> {
    const row = await executor('billing_product_events').where({ id }).first();
    return row ? toEvent(row) : null;
  }
}

function toDelivery(row: Record<string, unknown>): ProductEventDelivery {
  return {
    claim: { token: String(row.claim_token), owner: String(row.locked_by), expiresAt: dateFrom(row.locked_until) },
    id: Number(row.id),
    productEventId: Number(row.product_event_id),
    subscriberKey: String(row.subscriber_key),
    subscriberUrl: String(row.subscriber_url),
    authMode: String(row.auth_mode) as ProductEventDelivery['authMode'],
    status: String(row.status),
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    nextAttemptAt: dateFrom(row.next_attempt_at),
    event: toEvent({
      id: row.product_event_id,
      event_id: row.event_id,
      schema_version: row.schema_version,
      product_code: row.product_code,
      billing_account_id: row.billing_account_id,
      external_account_id: row.external_account_id,
      event_type: row.event_type,
      idempotency_key: row.idempotency_key,
      occurred_at: row.occurred_at,
      source_provider: row.source_provider,
      source_resource_type: row.source_resource_type,
      source_resource_id: row.source_resource_id,
      payload_json: row.payload_json
    })
  };
}

function toEvent(row: Record<string, unknown>): StoredProductEvent {
  return {
    id: Number(row.id),
    eventId: String(row.event_id),
    schemaVersion: Number(row.schema_version),
    productCode: String(row.product_code),
    billingAccountId: row.billing_account_id === null || row.billing_account_id === undefined ? null : Number(row.billing_account_id),
    externalAccountId: String(row.external_account_id),
    eventType: String(row.event_type) as StoredProductEvent['eventType'],
    idempotencyKey: String(row.idempotency_key),
    occurredAt: dateFrom(row.occurred_at),
    sourceProvider: String(row.source_provider),
    sourceResourceType: String(row.source_resource_type),
    sourceResourceId: String(row.source_resource_id),
    payload: parseJson<Record<string, unknown>>(row.payload_json, {})
  };
}

function dateFrom(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === 'number') return new Date(value);
  if (typeof value === 'string') {
    const numeric = Number(value);
    if (value.trim() && Number.isFinite(numeric)) return new Date(numeric);
  }
  return new Date(String(value));
}

function applyEventFilters(query: Knex.QueryBuilder, filters: ProductEventFilters): void {
  if (filters.productCode) query.where('e.product_code', filters.productCode);
  if (filters.billingAccountId !== undefined) query.where('e.billing_account_id', filters.billingAccountId);
  if (filters.externalAccountId) query.where('e.external_account_id', filters.externalAccountId);
  if (filters.eventType) query.where('e.event_type', filters.eventType);
  if (filters.provider) query.where('e.source_provider', filters.provider);
  if (filters.sourceResourceId) query.where('e.source_resource_id', filters.sourceResourceId);
  if (filters.search) {
    const search = `%${filters.search}%`;
    query.where((builder) => {
      builder
        .where('e.event_id', 'like', search)
        .orWhere('e.idempotency_key', 'like', search)
        .orWhere('e.external_account_id', 'like', search)
        .orWhere('e.event_type', 'like', search)
        .orWhere('e.source_resource_id', 'like', search);
    });
  }
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 500;
  return Math.min(1000, Math.max(1, Math.trunc(limit)));
}
