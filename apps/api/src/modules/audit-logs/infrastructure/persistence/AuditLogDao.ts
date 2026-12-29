import { ProviderOperationExecutionContextImpl } from '../../../providers/infrastructure/ProviderOperationExecutionContextImpl.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { stringifyJson } from '../../../../db/knex.js';
import type { AuditLogInput } from '../../application/AuditLogDtos.js';

@injectable()
export class AuditLogDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  insert(input: AuditLogInput): Promise<unknown> {
    const operation = ProviderOperationExecutionContextImpl.current();
    if (!operation) return this.insertRow(input);
    return this.db.transaction(async (transaction) => {
      const account = transaction('billing_accounts').where({ id: operation.input.billingAccountId });
      if (transaction.client.config.client === 'pg') account.forUpdate();
      await account.first();
      await new WorkLeaseDao(transaction).assertExecutionAuthority();
      return new AuditLogDao(transaction).insertRow(input);
    });
  }

  private insertRow(input: AuditLogInput): Promise<unknown> {
    const query = this.db('billing_admin_audit_logs').insert({
      ...(input.deduplicationKey ? { deduplication_key: input.deduplicationKey } : {}),
      admin_subject: input.admin.subject,
      admin_email: input.admin.email,
      action: input.action,
      resource_type: input.resourceType,
      resource_id: input.resourceId === undefined || input.resourceId === null ? null : String(input.resourceId),
      before_json: stringifyJson(input.before ?? null),
      after_json: stringifyJson(input.after ?? null),
      ip_address: input.ipAddress ?? null,
      user_agent: Array.isArray(input.userAgent) ? input.userAgent.join(', ') : (input.userAgent ?? null)
    });
    return input.deduplicationKey ? query.onConflict('deduplication_key').ignore() : query;
  }

  listRecent(limit = 500): Promise<Record<string, unknown>[]> {
    return this.db('billing_admin_audit_logs').orderBy('created_at', 'desc').limit(limit);
  }
}
