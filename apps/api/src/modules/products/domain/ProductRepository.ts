import type { ProductDto } from '@billing/types';
import type { ProductCreateInput, ProductUpdateInput } from '../application/ProductDtos.js';

export interface ProductRepository {
  list(): Promise<ProductDto[]>;
  findByCode(productCode: string): Promise<ProductDto | null>;
  create(input: ProductCreateInput): Promise<ProductDto>;
  update(productCode: string, input: ProductUpdateInput): Promise<ProductDto | null>;
}
