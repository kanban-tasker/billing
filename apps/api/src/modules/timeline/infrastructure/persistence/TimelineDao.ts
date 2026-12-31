import { isGrantEntry } from '../../../billing-activity/domain/TimelineProjection.js';
import { ProviderOperationExecutionContextImpl } from '../../../providers/infrastructure/ProviderOperationExecutionContextImpl.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { insertAndReturnId, stringifyJson } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import type { TimelineEventInput, TimelineFilters } from '../../application/TimelineDtos.js';

@injectable()
export class TimelineDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  async append(input: TimelineEventInput): Promise<Record<string, unknown>> {
    const operation = ProviderOperationExecutionContextImpl.current();
    if (operation) {
      return this.db.transaction(async (transaction) => {
        const account = transaction('billing_accounts').where({ id: operation.input.billingAccountId });
        if (transaction.client.config.client === 'pg') account.forUpdate();
        await account.first();
        await new WorkLeaseDao(transaction).assertExecutionAuthority();
        const dao = new TimelineDao(transaction);
        const id = await dao.insertTimelineEvent(input);
        return transaction('billing_account_timeline_events').where({ id }).first() as Promise<Record<string, unknown>>;
      });
    }
    const id = await this.insertTimelineEvent(input);
    return this.db('billing_account_timeline_events').where({ id }).first() as Promise<Record<string, unknown>>;
  }

  private async insertTimelineEvent(input: TimelineEventInput): Promise<number> {
    if (isGrantEntry(input.category, input.eventType, input.relatedResourceType, input.relatedResourceId)
      && input.billingAccountId != null) {
      // Reuse legacy entries even when the provider used a different claim or no key.
      // New concurrent writers use the same unique key as transactional fulfillment.
      const existing = await this.db('billing_account_timeline_events').where({
        product_code: input.productCode, billing_account_id: input.billingAccountId,
        category: input.category, event_type: input.eventType, related_resource_type: input.relatedResourceType,
        related_resource_id: String(input.relatedResourceId)
      }).first('id');
      if (existing) return Number(existing.id);
      input = { ...input, deduplicationKey: [
        input.productCode, input.billingAccountId, input.eventType, input.relatedResourceType, input.relatedResourceId
      ].join(':') };
    }
    const row = this.toTimelineRow(input);
    try {
      return await this.insertRow(row, input.deduplicationKey);
    } catch (error) {
      if (
        !isBillingAccountForeignKeyViolation(error) ||
        input.billingAccountId === undefined ||
        input.billingAccountId === null
      ) {
        throw error;
      }

      return this.insertRow(
        {
          ...row,
          billing_account_id: null,
          metadata_json: stringifyJson(withStaleBillingAccountMetadata(input.metadata, input.billingAccountId))
        },
        input.deduplicationKey
      );
    }
  }

  private async insertRow(row: Record<string, unknown>, key?: string): Promise<number> {
    if (!key) return insertAndReturnId(this.db, 'billing_account_timeline_events', row);
    await this.db('billing_account_timeline_events')
      .insert({ ...row, deduplication_key: key })
      .onConflict('deduplication_key')
      .ignore();
    const existing = await this.db('billing_account_timeline_events').where({ deduplication_key: key }).first();
    if (!existing) throw new Error('Timeline event could not be persisted.');
    return Number(existing.id);
  }

  private toTimelineRow(input: TimelineEventInput): Record<string, unknown> {
    return {
      product_code: input.productCode,
      billing_account_id: input.billingAccountId ?? null,
      external_account_id: input.externalAccountId ?? null,
      category: input.category,
      event_type: input.eventType,
      provider: input.provider ?? null,
      provider_resource_id: input.providerResourceId ?? null,
      related_resource_type: input.relatedResourceType ?? null,
      related_resource_id:
        input.relatedResourceId !== undefined && input.relatedResourceId !== null
          ? String(input.relatedResourceId)
          : null,
      provider_dashboard_url: input.providerDashboardUrl ?? null,
      severity: input.severity ?? 'info',
      summary: input.summary,
      metadata_json: stringifyJson(input.metadata ?? {})
    };
  }

  list(filters: TimelineFilters, limit = 500): Promise<Record<string, unknown>[]> {
    const query = this.db('billing_account_timeline_events').orderBy('event_time', 'desc').limit(limit);
    if (filters.productCode) query.where('product_code', filters.productCode);
    if (filters.externalAccountId) query.where('external_account_id', filters.externalAccountId);
    if (filters.billingAccountId !== undefined) query.where('billing_account_id', filters.billingAccountId);
    return query;
  }
}

function isBillingAccountForeignKeyViolation(error: unknown): boolean {
  const candidate = error as { code?: string; constraint?: string; message?: string } | null;
  return (
    (candidate?.code === '23503' &&
      candidate.constraint === 'billing_account_timeline_events_billing_account_id_foreign') ||
    candidate?.code === 'SQLITE_CONSTRAINT_FOREIGNKEY' ||
    Boolean(candidate?.message?.includes('FOREIGN KEY constraint failed'))
  );
}

function withStaleBillingAccountMetadata(metadata: unknown, staleBillingAccountId: number): Record<string, unknown> {
  const base =
    metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)
      : { value: metadata };
  return {
    ...base,
    staleBillingAccountId
  };
}
