import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { insertAndReturnId, stringifyJson } from '../../../../db/knex.js';
import type { ProviderMappingCreateInput, ProviderMappingUpdateInput } from '../../application/ProviderMappingDtos.js';

@injectable()
export class ProviderMappingDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  list(): Promise<Record<string, unknown>[]> {
    return this.db('billing_plan_provider_prices').orderBy(['product_code', 'plan_code', 'provider', 'price_variant_code', 'currency']);
  }

  listActiveByProduct(productCode: string): Promise<Record<string, unknown>[]> {
    return this.db('billing_plan_provider_prices').where({ product_code: productCode, active: true });
  }

  findActiveMapping(
    productCode: string,
    planCode: string,
    provider: string,
    priceVariantCode: string,
    currency: string
  ): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_plan_provider_prices')
      .where({
        product_code: productCode,
        plan_code: planCode,
        provider,
        price_variant_code: priceVariantCode,
        currency,
        active: true
      })
      .first();
  }

  findActiveByProviderPrice(provider: string, providerPriceId: string): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_plan_provider_prices')
      .where({
        provider,
        provider_price_id: providerPriceId,
        active: true
      })
      .first();
  }

  findById(id: string | number): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_plan_provider_prices').where({ id: id! }).first();
  }

  async create(input: ProviderMappingCreateInput): Promise<Record<string, unknown>> {
    const mappingId = await insertAndReturnId(this.db, 'billing_plan_provider_prices', {
      product_code: input.productCode,
      plan_code: input.planCode,
      provider: input.provider,
      price_variant_code: input.priceVariantCode,
      provider_product_id: input.providerProductId ?? null,
      provider_price_id: input.providerPriceId,
      lookup_key: input.lookupKey ?? null,
      currency: input.currency,
      unit_amount: input.unitAmount ?? null,
      active: input.active,
      metadata_json: stringifyJson(input.metadata)
    });
    return this.findById(mappingId!) as Promise<Record<string, unknown>>;
  }

  async update(id: string | number, input: ProviderMappingUpdateInput): Promise<Record<string, unknown> | undefined> {
    const update: Record<string, unknown> = { updated_at: this.db.fn.now() };
    if (input.providerProductId !== undefined) update.provider_product_id = input.providerProductId ?? null;
    if (input.providerPriceId !== undefined) update.provider_price_id = input.providerPriceId;
    if (input.priceVariantCode !== undefined) update.price_variant_code = input.priceVariantCode;
    if (input.lookupKey !== undefined) update.lookup_key = input.lookupKey ?? null;
    if (input.currency !== undefined) update.currency = input.currency;
    if (input.unitAmount !== undefined) update.unit_amount = input.unitAmount ?? null;
    if (input.active !== undefined) update.active = input.active;
    if (input.metadata !== undefined) update.metadata_json = stringifyJson(input.metadata);
    await this.db('billing_plan_provider_prices').where({ id: id! }).update(update);
    return this.findById(id!);
  }
}
