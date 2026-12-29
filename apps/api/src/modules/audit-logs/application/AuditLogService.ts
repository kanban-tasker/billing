import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { AuditLogRepository } from '../domain/AuditLogRepository.js';

@injectable()
export class AuditLogService {
  constructor(@inject(TYPES.AuditLogRepository) private readonly auditLogs: AuditLogRepository) {}

  listRecent(): Promise<Array<Record<string, unknown>>> {
    return this.auditLogs.listRecent();
  }
}
