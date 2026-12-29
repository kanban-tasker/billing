import { inject, injectable } from 'inversify';
import type { ProductDto } from '@billing/types';
import type { AdminIdentity } from '../../service-auth/domain/AuthTypes.js';
import { TYPES } from '../../../di/types.js';
import { notFound } from '../../../http/errors.js';
import type { AuditLogRepository } from '../../audit-logs/domain/AuditLogRepository.js';
import type { ProductRepository } from '../domain/ProductRepository.js';
import type { ProductCreateInput, ProductUpdateInput } from './ProductDtos.js';

@injectable()
export class ProductService {
  constructor(
    @inject(TYPES.ProductRepository) private readonly products: ProductRepository,
    @inject(TYPES.AuditLogRepository) private readonly auditLogs: AuditLogRepository
  ) {}

  list(): Promise<ProductDto[]> {
    return this.products.list();
  }

  async create(input: ProductCreateInput, audit: { admin: AdminIdentity; ipAddress?: string | null | undefined; userAgent?: string | string[] | null | undefined }): Promise<ProductDto> {
    const product = await this.products.create(input);
    await this.auditLogs.record({
      admin: audit.admin,
      action: 'product.create',
      resourceType: 'product',
      resourceId: product.productCode,
      after: product,
      ipAddress: audit.ipAddress,
      userAgent: audit.userAgent
    });
    return product;
  }

  async update(productCode: string, input: ProductUpdateInput, audit: { admin: AdminIdentity; ipAddress?: string | null | undefined; userAgent?: string | string[] | null | undefined }): Promise<ProductDto> {
    const before = await this.products.findByCode(productCode);
    if (!before) notFound('Product not found.');
    const after = await this.products.update(productCode, input);
    if (!after) notFound('Product not found.');
    await this.auditLogs.record({
      admin: audit.admin,
      action: 'product.update',
      resourceType: 'product',
      resourceId: productCode,
      before,
      after,
      ipAddress: audit.ipAddress,
      userAgent: audit.userAgent
    });
    return after;
  }
}
