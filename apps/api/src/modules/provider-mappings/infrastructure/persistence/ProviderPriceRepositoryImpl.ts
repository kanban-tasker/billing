import { inject, injectable } from 'inversify';
import type { ProviderPriceRepository } from '../../domain/ProviderPriceRepository.js';
import type { ProviderPriceMappingDto } from '@billing/types';
import { TYPES } from '../../../../di/types.js';
import { toMapping } from '../../../shared/mappers.js';
import { ProviderMappingDao } from './ProviderMappingDao.js';
import type { ProviderMappingCreateInput, ProviderMappingUpdateInput } from '../../application/ProviderMappingDtos.js';

@injectable()
export class ProviderPriceRepositoryImpl implements ProviderPriceRepository {
  constructor(@inject(TYPES.ProviderMappingDao) private readonly dao: ProviderMappingDao) {}

  async list(): Promise<ProviderPriceMappingDto[]> {
    return (await this.dao.list()).map(toMapping);
  }

  async listActiveByProduct(productCode: string): Promise<ProviderPriceMappingDto[]> {
    return (await this.dao.listActiveByProduct(productCode)).map(toMapping);
  }

  async findActiveMapping(
    productCode: string,
    planCode: string,
    provider: string,
    priceVariantCode: string,
    currency: string
  ): Promise<ProviderPriceMappingDto | null> {
    const row = await this.dao.findActiveMapping(productCode, planCode, provider, priceVariantCode, currency);
    return row ? toMapping(row) : null;
  }

  async findActiveByProviderPrice(provider: string, providerPriceId: string): Promise<ProviderPriceMappingDto | null> {
    const row = await this.dao.findActiveByProviderPrice(provider, providerPriceId);
    return row ? toMapping(row) : null;
  }

  async findById(id: string | number): Promise<ProviderPriceMappingDto | null> {
    const row = await this.dao.findById(id);
    return row ? toMapping(row) : null;
  }

  create(input: ProviderMappingCreateInput): Promise<ProviderPriceMappingDto> {
    return this.dao.create(input).then(toMapping);
  }

  async update(id: string | number, input: ProviderMappingUpdateInput): Promise<ProviderPriceMappingDto | null> {
    const row = await this.dao.update(id, input);
    return row ? toMapping(row) : null;
  }
}
