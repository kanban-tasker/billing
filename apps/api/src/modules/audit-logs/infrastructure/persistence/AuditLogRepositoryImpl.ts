import { inject, injectable } from 'inversify';
import type { AuditLogRepository } from '../../domain/AuditLogRepository.js';
import { TYPES } from '../../../../di/types.js';
import { parseJson } from '../../../../db/knex.js';
import { toIso } from '../../../shared/mappers.js';
import { AuditLogDao } from './AuditLogDao.js';
import type { AuditLogInput } from '../../application/AuditLogDtos.js';

@injectable()
export class AuditLogRepositoryImpl implements AuditLogRepository {
  constructor(@inject(TYPES.AuditLogDao) private readonly dao: AuditLogDao) {}

  record(input: AuditLogInput): Promise<unknown> {
    return this.dao.insert(input);
  }

  async listRecent(): Promise<Array<Record<string, unknown>>> {
    const rows = await this.dao.listRecent();
    return rows.map((row: any) => ({
      id: row.id,
      adminSubject: row.admin_subject,
      adminEmail: row.admin_email,
      action: row.action,
      resourceType: row.resource_type,
      resourceId: row.resource_id,
      before: parseJson(row.before_json, null),
      after: parseJson(row.after_json, null),
      ipAddress: row.ip_address,
      userAgent: row.user_agent,
      createdAt: toIso(row.created_at)
    }));
  }
}
