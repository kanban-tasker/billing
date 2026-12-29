import type { Knex } from 'knex';
export class PurchaseConsistencyDao {
  constructor(private readonly db: Knex) {}
  async report(): Promise<Record<string, unknown>[]> {
    const rows = await this.db('billing_purchases as p')
      .join('billing_plans as plan', function () { this.on('p.product_code', 'plan.product_code').andOn('p.plan_code', 'plan.plan_code'); })
      .join('billing_entitlement_grants as g', 'g.purchase_id', 'p.id')
      .where('p.refunded_amount', '>', 0).where('g.status', 'active')
      .select('p.id as purchaseId', 'p.product_code as productCode', 'p.plan_code as planCode',
        'p.status as purchaseStatus', 'p.amount', 'p.refunded_amount as refundedAmount',
        'plan.purchase_entitlement_policy as policy', 'g.feature_key as featureKey');
    return rows.map(row => ({
      ...row,
      classification: Number(row.amount) > 0 && Number(row.refundedAmount) >= Number(row.amount) &&
        row.policy === 'revoke_on_full_refund' ? 'policy_violation'
        : row.policy === 'manual_review' ? 'retained_for_manual_review' : 'retained_by_partial_refund_policy'
    }));
  }
}
