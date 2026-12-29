import type { AuditLogInput } from '../application/AuditLogDtos.js';

export interface AuditLogRepository {
  record(input: AuditLogInput): Promise<unknown>;
  listRecent(): Promise<Array<Record<string, unknown>>>;
}
