import { inject, injectable } from 'inversify';
import type { ProductRepository } from '../../domain/ProductRepository.js';
import type { ProductDto } from '@billing/types';
import { TYPES } from '../../../../di/types.js';
import { toProduct } from '../../../shared/mappers.js';
import { ProductDao } from './ProductDao.js';
import type { ProductCreateInput, ProductUpdateInput } from '../../application/ProductDtos.js';

@injectable()
export class ProductRepositoryImpl implements ProductRepository {
  constructor(@inject(TYPES.ProductDao) private readonly dao: ProductDao) {}

  async list(): Promise<ProductDto[]> {
    return (await this.dao.list()).map(toProduct);
  }

  async findByCode(productCode: string): Promise<ProductDto | null> {
    const row = await this.dao.findByCode(productCode);
    return row ? toProduct(row) : null;
  }

  create(input: ProductCreateInput): Promise<ProductDto> {
    return this.dao.create(input).then(toProduct);
  }

  async update(productCode: string, input: ProductUpdateInput): Promise<ProductDto | null> {
    const row = await this.dao.update(productCode, input);
    return row ? toProduct(row) : null;
  }
}
