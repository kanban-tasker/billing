import { inject, injectable } from 'inversify';
import type { PlanDto } from '@billing/types';
import type { AdminIdentity } from '../../service-auth/domain/AuthTypes.js';
import { TYPES } from '../../../di/types.js';
import { notFound } from '../../../http/errors.js';
import type { ProductRepository } from '../../products/domain/ProductRepository.js';
import type { AuditLogRepository } from '../../audit-logs/domain/AuditLogRepository.js';
import type { PlanRepository } from '../domain/PlanRepository.js';
import type { PlanCreateInput, PlanUpdateInput } from './PlanDtos.js';

@injectable()
export class PlanService {
  constructor(
    @inject(TYPES.PlanRepository) private readonly plans: PlanRepository,
    @inject(TYPES.ProductRepository) private readonly products: ProductRepository,
    @inject(TYPES.AuditLogRepository) private readonly auditLogs: AuditLogRepository
  ) {}

  list(productCode: string): Promise<PlanDto[]> {
    return this.plans.list(productCode);
  }

  async create(productCode: string, input: PlanCreateInput, audit: { admin: AdminIdentity; ipAddress?: string | null | undefined; userAgent?: string | string[] | null | undefined }): Promise<PlanDto> {
    const product = await this.products.findByCode(productCode);
    if (!product) notFound('Product not found.');
    const plan = await this.plans.create(productCode, input);
    await this.auditLogs.record({ admin: audit.admin, action: 'plan.create', resourceType: 'plan', resourceId: `${productCode}/${plan.planCode}`, after: plan, ipAddress: audit.ipAddress, userAgent: audit.userAgent });
    return plan;
  }

  async update(productCode: string, planCode: string, input: PlanUpdateInput, audit: { admin: AdminIdentity; ipAddress?: string | null | undefined; userAgent?: string | string[] | null | undefined }): Promise<PlanDto> {
    const before = await this.plans.find(productCode, planCode);
    if (!before) notFound('Plan not found.');
    const after = await this.plans.update(productCode, planCode, input);
    if (!after) notFound('Plan not found.');
    await this.auditLogs.record({ admin: audit.admin, action: 'plan.update', resourceType: 'plan', resourceId: `${productCode}/${planCode}`, before, after, ipAddress: audit.ipAddress, userAgent: audit.userAgent });
    return after;
  }
}
