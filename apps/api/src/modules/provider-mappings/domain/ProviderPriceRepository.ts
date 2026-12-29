import type { ProviderPriceMappingDto } from '@billing/types';
import type { ProviderMappingCreateInput, ProviderMappingUpdateInput } from '../application/ProviderMappingDtos.js';

export interface ProviderPriceRepository {
  list(): Promise<ProviderPriceMappingDto[]>;
  listActiveByProduct(productCode: string): Promise<ProviderPriceMappingDto[]>;
  findActiveMapping(
    productCode: string,
    planCode: string,
    provider: string,
    priceVariantCode: string,
    currency: string
  ): Promise<ProviderPriceMappingDto | null>;
  findActiveByProviderPrice(provider: string, providerPriceId: string): Promise<ProviderPriceMappingDto | null>;
  findById(id: string | number): Promise<ProviderPriceMappingDto | null>;
  create(input: ProviderMappingCreateInput): Promise<ProviderPriceMappingDto>;
  update(id: string | number, input: ProviderMappingUpdateInput): Promise<ProviderPriceMappingDto | null>;
}
