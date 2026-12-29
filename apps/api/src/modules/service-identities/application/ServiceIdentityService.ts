import { inject, injectable } from 'inversify';
import type { ServiceIdentityDto } from '@billing/types';
import type { AdminIdentity } from '../../service-auth/domain/AuthTypes.js';
import { TYPES } from '../../../di/types.js';
import { notFound } from '../../../http/errors.js';
import type { AuditLogRepository } from '../../audit-logs/domain/AuditLogRepository.js';
import type { ServiceIdentityRepository } from '../domain/ServiceIdentityRepository.js';
import type { ServiceIdentityCreateInput, ServiceIdentityUpdateInput } from './ServiceIdentityDtos.js';

@injectable()
export class ServiceIdentityService {
  constructor(
    @inject(TYPES.ServiceIdentityRepository) private readonly identities: ServiceIdentityRepository,
    @inject(TYPES.AuditLogRepository) private readonly auditLogs: AuditLogRepository
  ) {}

  list(): Promise<ServiceIdentityDto[]> {
    return this.identities.list();
  }

  async create(input: ServiceIdentityCreateInput, audit: { admin: AdminIdentity; ipAddress?: string | null | undefined; userAgent?: string | string[] | null | undefined }): Promise<ServiceIdentityDto> {
    const identity = await this.identities.create(input);
    await this.auditLogs.record({ admin: audit.admin, action: 'service_identity.create', resourceType: 'service_identity', resourceId: identity.id, after: identity, ipAddress: audit.ipAddress, userAgent: audit.userAgent });
    return identity;
  }

  async update(id: string, input: ServiceIdentityUpdateInput, audit: { admin: AdminIdentity; ipAddress?: string | null | undefined; userAgent?: string | string[] | null | undefined }): Promise<ServiceIdentityDto> {
    const before = await this.identities.findById(id);
    if (!before) notFound('Service identity not found.');
    const after = await this.identities.update(id, input);
    if (!after) notFound('Service identity not found.');
    await this.auditLogs.record({ admin: audit.admin, action: 'service_identity.update', resourceType: 'service_identity', resourceId: id, before, after, ipAddress: audit.ipAddress, userAgent: audit.userAgent });
    return after;
  }
}
