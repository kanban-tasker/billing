import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import type { LifecycleEventFilters } from '../../domain/RefundRepository.js';

@injectable()
export class RefundDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  list(filters: LifecycleEventFilters = {}, limit = 500): Promise<Record<string, unknown>[]> {
    const query = this.db('billing_purchase_events as event')
      .join('billing_purchases as purchase', 'purchase.id', 'event.purchase_id')
      .leftJoin('billing_accounts as account', 'account.id', 'purchase.billing_account_id')
      .where('event.lifecycle_type', 'refund')
      .select(
        'event.*',
        'purchase.product_code as product_code',
        'purchase.plan_code as plan_code',
        'account.external_account_id as external_account_id',
        'account.email as account_email'
      )
      .orderBy('event.updated_at', 'desc')
      .limit(limit);
    applyFilters(query, filters);
    return query;
  }
}

export function applyFilters(query: Knex.QueryBuilder, filters: LifecycleEventFilters): void {
  if (filters.billingAccountId !== undefined) query.where('purchase.billing_account_id', filters.billingAccountId);
  if (filters.externalAccountId) query.where('account.external_account_id', filters.externalAccountId);
  if (filters.productCode) query.where('purchase.product_code', filters.productCode);
  if (filters.planCode) query.where('purchase.plan_code', filters.planCode);
  if (filters.status) query.where('event.status', filters.status);
  if (filters.search) {
    const search = `%${filters.search}%`;
    query.andWhere((builder) => {
      builder
        .where('account.external_account_id', 'like', search)
        .orWhere('account.email', 'like', search)
        .orWhere('purchase.plan_code', 'like', search)
        .orWhere('event.provider_object_id', 'like', search);
    });
  }
}
