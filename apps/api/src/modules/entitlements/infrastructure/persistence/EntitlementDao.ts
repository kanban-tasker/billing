import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { stringifyJson } from '../../../../db/knex.js';

function valueType(value: unknown): string {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') return 'string';
  return 'json';
}

@injectable()
export class EntitlementDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  list(productCode: string, planCode: string): Promise<Record<string, unknown>[]> {
    return this.db('billing_entitlements').where({ product_code: productCode, plan_code: planCode }).orderBy('feature_key');
  }

  async replace(productCode: string, planCode: string, entitlements: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    await this.db.transaction(async (trx) => {
      await trx('billing_entitlements').where({ product_code: productCode, plan_code: planCode }).delete();
      for (const [featureKey, value] of Object.entries(entitlements)) {
        await trx('billing_entitlements').insert({
          product_code: productCode,
          plan_code: planCode,
          feature_key: featureKey,
          value_type: valueType(value),
          value_json: stringifyJson(value)
        });
      }
    });
    return this.list(productCode, planCode);
  }
}
