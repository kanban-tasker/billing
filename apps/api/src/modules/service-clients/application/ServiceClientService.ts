import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { inject, injectable } from 'inversify';
import type { ServiceClientDto } from '@billing/types';
import type { AdminIdentity } from '../../service-auth/domain/AuthTypes.js';
import { TYPES } from '../../../di/types.js';
import { notFound } from '../../../http/errors.js';
import type { AuditLogRepository } from '../../audit-logs/domain/AuditLogRepository.js';
import type { ServiceClientRepository } from '../domain/ServiceClientRepository.js';
import type { ServiceClientCreateInput, ServiceClientUpdateInput } from './ServiceClientDtos.js';

function createSecret(): string {
  return `bill_${crypto.randomBytes(32).toString('base64url')}`;
}

function redact(row: Record<string, unknown>): Record<string, unknown> {
  return { ...row, client_secret_hash: '[redacted]' };
}

@injectable()
export class ServiceClientService {
  constructor(
    @inject(TYPES.ServiceClientRepository) private readonly clients: ServiceClientRepository,
    @inject(TYPES.AuditLogRepository) private readonly auditLogs: AuditLogRepository
  ) {}

  list(): Promise<ServiceClientDto[]> {
    return this.clients.list();
  }

  async create(input: ServiceClientCreateInput, audit: { admin: AdminIdentity; ipAddress?: string | null | undefined; userAgent?: string | string[] | null | undefined }) {
    const clientSecret = createSecret();
    const { dto, row } = await this.clients.create(input, await bcrypt.hash(clientSecret, 12));
    await this.auditLogs.record({ admin: audit.admin, action: 'service_client.create', resourceType: 'service_client', resourceId: input.clientId, after: redact(row), ipAddress: audit.ipAddress, userAgent: audit.userAgent });
    return { client: dto, clientSecret };
  }

  async rotateSecret(id: string, audit: { admin: AdminIdentity; ipAddress?: string | null | undefined; userAgent?: string | string[] | null | undefined }) {
    const before = await this.clients.findById(id);
    if (!before) notFound('Service client not found.');
    const clientSecret = createSecret();
    const updated = await this.clients.rotateSecret(id, await bcrypt.hash(clientSecret, 12));
    if (!updated) notFound('Service client not found.');
    await this.auditLogs.record({ admin: audit.admin, action: 'service_client.rotate_secret', resourceType: 'service_client', resourceId: before.clientId, before, after: redact(updated.row), ipAddress: audit.ipAddress, userAgent: audit.userAgent });
    return { client: updated.dto, clientSecret };
  }

  async update(id: string, input: ServiceClientUpdateInput, audit: { admin: AdminIdentity; ipAddress?: string | null | undefined; userAgent?: string | string[] | null | undefined }): Promise<ServiceClientDto> {
    const before = await this.clients.findById(id);
    if (!before) notFound('Service client not found.');
    const updated = await this.clients.update(id, input);
    if (!updated) notFound('Service client not found.');
    await this.auditLogs.record({ admin: audit.admin, action: 'service_client.update', resourceType: 'service_client', resourceId: updated.dto.clientId, before, after: redact(updated.row), ipAddress: audit.ipAddress, userAgent: audit.userAgent });
    return updated.dto;
  }
}
