import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import type { LifecycleEventFilters } from '../../../refunds/domain/RefundRepository.js';
import { applyFilters } from '../../../refunds/infrastructure/persistence/RefundDao.js';

@injectable()
export class DisputeDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  list(filters: LifecycleEventFilters = {}, limit = 500): Promise<Record<string, unknown>[]> {
    const query = this.db('billing_purchase_events as event')
      .join('billing_purchases as purchase', 'purchase.id', 'event.purchase_id')
      .leftJoin('billing_accounts as account', 'account.id', 'purchase.billing_account_id')
      .where('event.lifecycle_type', 'dispute')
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
