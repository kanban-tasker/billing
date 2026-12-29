import type { AdminIdentity } from '../../service-auth/domain/AuthTypes.js';

export interface AuditLogInput {
  deduplicationKey?: string | undefined;
  admin: AdminIdentity;
  action: string;
  resourceType: string;
  resourceId?: string | number | null;
  before?: unknown;
  after?: unknown;
  ipAddress?: string | null | undefined;
  userAgent?: string | string[] | null | undefined;
}
