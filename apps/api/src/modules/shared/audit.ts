import type { AdminIdentity } from '../service-auth/domain/AuthTypes.js';
import { db, stringifyJson } from '../../db/knex.js';

export async function audit(input: {
  admin: AdminIdentity;
  action: string;
  resourceType: string;
  resourceId?: string | number | null | undefined;
  before?: unknown;
  after?: unknown;
  ipAddress?: string | null | undefined;
  userAgent?: string | string[] | null | undefined;
}): Promise<void> {
  await db('billing_admin_audit_logs').insert({
    admin_subject: input.admin.subject,
    admin_email: input.admin.email,
    action: input.action,
    resource_type: input.resourceType,
    resource_id: input.resourceId === undefined || input.resourceId === null ? null : String(input.resourceId),
    before_json: stringifyJson(input.before ?? null),
    after_json: stringifyJson(input.after ?? null),
    ip_address: input.ipAddress ?? null,
    user_agent: Array.isArray(input.userAgent) ? input.userAgent.join(', ') : input.userAgent ?? null
  });
}
