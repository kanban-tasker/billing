import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { insertAndReturnId } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import type { ProductCreateInput, ProductUpdateInput } from '../../application/ProductDtos.js';

@injectable()
export class ProductDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  list(): Promise<Record<string, unknown>[]> {
    return this.db('billing_products').orderBy('product_code');
  }

  findByCode(productCode: string): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_products').where({ product_code: productCode }).first();
  }

  async create(input: ProductCreateInput): Promise<Record<string, unknown>> {
    const productId = await insertAndReturnId(this.db, 'billing_products', {
      product_code: input.productCode,
      name: input.name,
      description: input.description ?? null,
      default_provider: input.defaultProvider,
      enabled: input.enabled
    });
    const row = await this.db('billing_products').where({ id: productId! }).first();
    return row as Record<string, unknown>;
  }

  async update(productCode: string, input: ProductUpdateInput): Promise<Record<string, unknown> | undefined> {
    const update: Record<string, unknown> = { updated_at: this.db.fn.now() };
    if (input.name !== undefined) update.name = input.name;
    if (input.description !== undefined) update.description = input.description ?? null;
    if (input.defaultProvider !== undefined) update.default_provider = input.defaultProvider;
    if (input.enabled !== undefined) update.enabled = input.enabled;
    await this.db('billing_products').where({ product_code: productCode }).update(update);
    return this.findByCode(productCode);
  }
}
