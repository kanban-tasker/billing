import { inject, injectable } from 'inversify';
import type { EntitlementDto } from '@billing/types';
import type { AdminIdentity } from '../../service-auth/domain/AuthTypes.js';
import { TYPES } from '../../../di/types.js';
import { notFound } from '../../../http/errors.js';
import type { AuditLogRepository } from '../../audit-logs/domain/AuditLogRepository.js';
import type { PlanRepository } from '../../plans/domain/PlanRepository.js';
import type { EntitlementRepository } from '../domain/EntitlementRepository.js';

@injectable()
export class EntitlementService {
  constructor(
    @inject(TYPES.EntitlementRepository) private readonly entitlements: EntitlementRepository,
    @inject(TYPES.PlanRepository) private readonly plans: PlanRepository,
    @inject(TYPES.AuditLogRepository) private readonly auditLogs: AuditLogRepository
  ) {}

  list(productCode: string, planCode: string): Promise<EntitlementDto[]> {
    return this.entitlements.list(productCode, planCode);
  }

  async replace(productCode: string, planCode: string, values: Record<string, unknown>, audit: { admin: AdminIdentity; ipAddress?: string | null | undefined; userAgent?: string | string[] | null | undefined }): Promise<EntitlementDto[]> {
    const plan = await this.plans.find(productCode, planCode);
    if (!plan) notFound('Plan not found.');
    const before = await this.entitlements.list(productCode, planCode);
    const after = await this.entitlements.replace(productCode, planCode, values);
    await this.auditLogs.record({ admin: audit.admin, action: 'entitlements.replace', resourceType: 'entitlements', resourceId: `${productCode}/${planCode}`, before, after, ipAddress: audit.ipAddress, userAgent: audit.userAgent });
    return after;
  }
}
