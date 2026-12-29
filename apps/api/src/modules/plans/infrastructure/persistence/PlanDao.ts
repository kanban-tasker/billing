import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { insertAndReturnId } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import type { PlanCreateInput, PlanUpdateInput } from '../../application/PlanDtos.js';

@injectable()
export class PlanDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  list(productCode: string): Promise<Record<string, unknown>[]> {
    return this.db('billing_plans').where({ product_code: productCode }).orderBy(['sort_order', 'plan_code']);
  }

  listPublic(productCode: string): Promise<Record<string, unknown>[]> {
    return this.db('billing_plans').where({ product_code: productCode, public: true, enabled: true }).orderBy(['sort_order', 'plan_code']);
  }

  find(productCode: string, planCode: string): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_plans').where({ product_code: productCode, plan_code: planCode }).first();
  }

  async create(productCode: string, input: PlanCreateInput): Promise<Record<string, unknown>> {
    const planId = await insertAndReturnId(this.db, 'billing_plans', {
      product_code: productCode,
      plan_code: input.planCode,
      display_name: input.displayName,
      description: input.description ?? null,
      billing_interval: input.billingInterval,
      purchase_entitlement_policy: input.purchaseEntitlementPolicy,
      dispute_entitlement_policy: input.disputeEntitlementPolicy,
      public: input.public,
      sort_order: input.sortOrder,
      enabled: input.enabled
    });
    return this.db('billing_plans').where({ id: planId! }).first() as Promise<Record<string, unknown>>;
  }

  async update(productCode: string, planCode: string, input: PlanUpdateInput): Promise<Record<string, unknown> | undefined> {
    const update: Record<string, unknown> = { updated_at: this.db.fn.now() };
    if (input.displayName !== undefined) update.display_name = input.displayName;
    if (input.description !== undefined) update.description = input.description ?? null;
    if (input.billingInterval !== undefined) update.billing_interval = input.billingInterval;
    if (input.purchaseEntitlementPolicy !== undefined) update.purchase_entitlement_policy = input.purchaseEntitlementPolicy;
    if (input.disputeEntitlementPolicy !== undefined) update.dispute_entitlement_policy = input.disputeEntitlementPolicy;
    if (input.public !== undefined) update.public = input.public;
    if (input.sortOrder !== undefined) update.sort_order = input.sortOrder;
    if (input.enabled !== undefined) update.enabled = input.enabled;
    await this.db('billing_plans').where({ product_code: productCode, plan_code: planCode }).update(update);
    return this.find(productCode, planCode);
  }
}
