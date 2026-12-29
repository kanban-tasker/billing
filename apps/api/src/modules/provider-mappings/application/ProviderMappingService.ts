import { inject, injectable } from 'inversify';
import type { ProviderPriceMappingDto } from '@billing/types';
import type { AdminIdentity } from '../../service-auth/domain/AuthTypes.js';
import { TYPES } from '../../../di/types.js';
import { notFound } from '../../../http/errors.js';
import type { AuditLogRepository } from '../../audit-logs/domain/AuditLogRepository.js';
import type { ProviderPriceRepository } from '../domain/ProviderPriceRepository.js';
import type { ProviderMappingCreateInput, ProviderMappingUpdateInput } from './ProviderMappingDtos.js';

@injectable()
export class ProviderMappingService {
  constructor(
    @inject(TYPES.ProviderMappingRepository) private readonly mappings: ProviderPriceRepository,
    @inject(TYPES.AuditLogRepository) private readonly auditLogs: AuditLogRepository
  ) {}

  list(): Promise<ProviderPriceMappingDto[]> {
    return this.mappings.list();
  }

  async create(input: ProviderMappingCreateInput, audit: { admin: AdminIdentity; ipAddress?: string | null | undefined; userAgent?: string | string[] | null | undefined }): Promise<ProviderPriceMappingDto> {
    const mapping = await this.mappings.create(input);
    await this.auditLogs.record({ admin: audit.admin, action: 'provider_mapping.create', resourceType: 'provider_mapping', resourceId: mapping.id, after: mapping, ipAddress: audit.ipAddress, userAgent: audit.userAgent });
    return mapping;
  }

  async update(id: string, input: ProviderMappingUpdateInput, audit: { admin: AdminIdentity; ipAddress?: string | null | undefined; userAgent?: string | string[] | null | undefined }): Promise<ProviderPriceMappingDto> {
    const before = await this.mappings.findById(id);
    if (!before) notFound('Provider mapping not found.');
    const after = await this.mappings.update(id, input);
    if (!after) notFound('Provider mapping not found.');
    await this.auditLogs.record({ admin: audit.admin, action: 'provider_mapping.update', resourceType: 'provider_mapping', resourceId: id, before, after, ipAddress: audit.ipAddress, userAgent: audit.userAgent });
    return after;
  }
}
