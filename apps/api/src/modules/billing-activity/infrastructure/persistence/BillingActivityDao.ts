import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { stringifyJson } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import type { BillingActivityFilters, BillingActivityInput } from '../../application/BillingActivityDtos.js';

const TABLE = 'billing_activity_events';

@injectable()
export class BillingActivityDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  async record(input: BillingActivityInput & { dedupeKey: string }): Promise<Record<string, unknown>> {
    const now = new Date();
    const row = {
      dedupe_key: input.dedupeKey,
      product_code: input.productCode ?? null,
      billing_account_id: input.billingAccountId ?? null,
      external_account_id: input.externalAccountId ?? null,
      plan_code: input.planCode ?? null,
      provider: input.provider ?? null,
      activity_type: input.activityType,
      event_type: input.eventType,
      title: input.title,
      summary: input.summary ?? null,
      status: input.status ?? 'processed',
      severity: input.severity ?? 'info',
      amount: input.amount ?? null,
      currency: input.currency ?? null,
      provider_resource_id: input.providerResourceId ?? null,
      related_resource_type: input.relatedResourceType ?? null,
      related_resource_id: input.relatedResourceId !== undefined && input.relatedResourceId !== null ? String(input.relatedResourceId) : null,
      provider_dashboard_url: input.providerDashboardUrl ?? null,
      occurred_at: input.occurredAt ?? now,
      metadata_json: stringifyJson(input.metadata ?? {}),
      created_at: now,
      updated_at: now
    };
    await this.db(TABLE)
      .insert(row)
      .onConflict('dedupe_key')
      .merge({
        product_code: row.product_code,
        billing_account_id: row.billing_account_id,
        external_account_id: row.external_account_id,
        plan_code: row.plan_code,
        provider: row.provider,
        activity_type: row.activity_type,
        event_type: row.event_type,
        title: row.title,
        summary: row.summary,
        status: row.status,
        severity: row.severity,
        amount: row.amount,
        currency: row.currency,
        provider_resource_id: row.provider_resource_id,
        related_resource_type: row.related_resource_type,
        related_resource_id: row.related_resource_id,
        provider_dashboard_url: row.provider_dashboard_url,
        occurred_at: row.occurred_at,
        metadata_json: row.metadata_json,
        updated_at: now
      });
    return this.db(TABLE).where({ dedupe_key: input.dedupeKey }).first() as Promise<Record<string, unknown>>;
  }

  list(filters: BillingActivityFilters): Promise<Record<string, unknown>[]> {
    // Enrich retained activity on read; never backfill identity or replay fulfillment.
    const externalAccountId = this.db.raw('coalesce(nullif(??, ?), ??)', [
      'activity.external_account_id', '', 'account.external_account_id'
    ]);
    const query = this.db(`${TABLE} as activity`)
      .leftJoin('billing_accounts as account', join => {
        join.on('account.id', 'activity.billing_account_id')
          .andOn('account.product_code', 'activity.product_code')
          .onNull('account.deleted_at');
      })
      .select('activity.*', { resolved_external_account_id: externalAccountId })
      .orderBy('activity.occurred_at', 'desc').limit(filters.limit ?? 500);
    if (filters.productCode) query.where('activity.product_code', filters.productCode);
    if (filters.billingAccountId !== undefined) query.where('activity.billing_account_id', filters.billingAccountId);
    if (filters.externalAccountId) query.whereRaw('? = ?', [externalAccountId, filters.externalAccountId]);
    if (filters.planCode) query.where('activity.plan_code', filters.planCode);
    if (filters.provider) query.where('activity.provider', filters.provider);
    if (filters.activityType) query.where('activity.activity_type', filters.activityType);
    if (filters.status) query.where('activity.status', filters.status);
    if (filters.search) {
      const pattern = `%${filters.search}%`;
      query.where((builder) => {
        builder
          .where('activity.title', 'like', pattern)
          .orWhere('activity.summary', 'like', pattern)
          .orWhereRaw('? like ?', [externalAccountId, pattern])
          .orWhere('activity.provider_resource_id', 'like', pattern)
          .orWhere('activity.event_type', 'like', pattern);
      });
    }
    return query;
  }
}
