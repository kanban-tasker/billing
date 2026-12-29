import { configService } from '../../../../config.js';
import { JobDao } from '../../../jobs/infrastructure/persistence/JobDao.js';
import { createHash, randomUUID } from 'node:crypto';
import { inject, injectable } from 'inversify';
import type { Knex } from 'knex';
import { TYPES } from '../../../../di/types.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import type { ProviderOperationInput, ClaimedProviderOperation } from '../../domain/ProviderOperationRepository.js';
import { providerOperationAccountEligible } from '../../domain/ProviderOperationAccountEligibility.js';

export type OperationAcquireRow =
  | {
      status: 'claimed' | 'succeeded';
      row: Record<string, unknown>;
    }
  | { status: 'busy' | 'attention' | 'conflict' | 'unavailable' };

const TABLE = 'billing_provider_operations';

@injectable()
export class ProviderOperationDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  find(id: string): Promise<Record<string, unknown> | undefined> {
    return this.db(TABLE).where({ operation_id: id }).first();
  }

  acquire(input: ProviderOperationInput, owner: string): Promise<OperationAcquireRow> {
    return this.db.transaction(async (transaction) => {
      if (!(await this.lockAccount(transaction, input))) return { status: 'unavailable' };
      await new WorkLeaseDao(transaction).assertExecutionAuthority();
      const now = await new WorkLeaseDao(transaction).now();
      const identity = hash([
        input.productCode,
        input.billingAccountId,
        input.accountGeneration,
        input.provider,
        input.environment,
        input.kind,
        input.scope,
        input.identity
      ]);
      const scope = hash([
        input.productCode,
        input.billingAccountId,
        input.accountGeneration,
        input.provider,
        input.environment,
        input.scope
      ]);
      let row = await transaction(TABLE).where({ identity_hash: identity }).first();
      if (!row) {
        const unresolved = await transaction(TABLE)
          .where({ scope_hash: scope })
          .whereIn('status', ['processing', 'uncertain', 'attention'])
          .first();
        if (unresolved) return { status: 'busy' };
        row = await this.insert(transaction, input, identity, scope, now);
      }
      return this.claim(transaction, input, row, owner, now);
    });
  }

  private async insert(
    transaction: Knex.Transaction,
    input: ProviderOperationInput,
    identity: string,
    scope: string,
    now: Date
  ): Promise<Record<string, unknown>> {
    const row = {
      operation_id: randomUUID(),
      identity_hash: identity,
      product_code: input.productCode,
      billing_account_id: input.billingAccountId,
      account_generation: input.accountGeneration,
      provider: input.provider,
      provider_environment: input.environment,
      operation_kind: input.kind,
      scope_hash: scope,
      request_fingerprint: input.fingerprint,
      input_json: JSON.stringify(input),
      provider_key: input.providerKey ?? randomUUID(),
      status: 'pending',
      attempts: 0,
      retry_until: new Date(now.getTime() + input.replayWindowMs),
      created_at: now,
      updated_at: now
    };
    await transaction(TABLE).insert(row);
    if (input.recoveryJobType) {
      await new JobDao(transaction).enqueue(configService.getString('jobs.queue.name'), {
        jobId: `provider-operation:${row.operation_id}`,
        jobType: input.recoveryJobType,
        payload: { operationId: row.operation_id },
        runAfter: new Date(now.getTime() + 5000)
      });
    }
    return row;
  }

  private async claim(
    transaction: Knex.Transaction,
    input: ProviderOperationInput,
    row: Record<string, unknown>,
    owner: string,
    now: Date
  ): Promise<OperationAcquireRow> {
    if (row.request_fingerprint !== input.fingerprint) return { status: 'conflict' };
    if (row.status === 'succeeded') return { status: 'succeeded', row };
    if (date(row.locked_until) > now.getTime() || date(row.retry_after) > now.getTime()) return { status: 'busy' };
    if (
      row.status === 'attention' ||
      (Number(row.attempts) > 0 && date(row.retry_until) <= now.getTime()) ||
      Number(row.attempts) >= 5
    ) {
      await transaction(TABLE)
        .where({ operation_id: row.operation_id })
        .update({ status: 'attention', updated_at: now });
      return { status: 'attention' };
    }
    const claim = await new WorkLeaseDao(transaction).issue(owner);
    const update = {
      status: 'processing',
      claim_token: claim.token,
      locked_by: claim.owner,
      locked_until: claim.expiresAt,
      attempts: Number(row.attempts) + 1,
      updated_at: now
    };
    await transaction(TABLE).where({ operation_id: row.operation_id }).update(update);
    return { status: 'claimed', row: { ...row, ...update } };
  }

  renew(operation: ClaimedProviderOperation): Promise<boolean> {
    return this.transition(operation, async (transaction) => {
      return new WorkLeaseDao(transaction).renew(TABLE, { operation_id: operation.id }, operation.claim);
    });
  }

  succeed(operation: ClaimedProviderOperation, result: unknown): Promise<boolean> {
    return this.transition(operation, async (transaction) => {
      const changed = await new WorkLeaseDao(transaction)
        .owned(TABLE, { operation_id: operation.id }, operation.claim)
        .update({
          status: 'succeeded',
          result_json: JSON.stringify(result),
          claim_token: null,
          locked_by: null,
          locked_until: null,
          updated_at: transaction.fn.now()
        });
      return changed === 1;
    });
  }

  uncertain(operation: ClaimedProviderOperation): Promise<boolean> {
    return this.transition(operation, async (transaction) => {
      const now = await new WorkLeaseDao(transaction).now();
      const changed = await new WorkLeaseDao(transaction)
        .owned(TABLE, { operation_id: operation.id }, operation.claim)
        .update({
          status: 'uncertain',
          retry_after: new Date(now.getTime() + 5000),
          claim_token: null,
          locked_by: null,
          locked_until: null,
          updated_at: now
        });
      return changed === 1;
    });
  }

  private transition(
    operation: ClaimedProviderOperation,
    update: (transaction: Knex.Transaction) => Promise<boolean>
  ): Promise<boolean> {
    return this.db.transaction(async (transaction) => {
      if (!(await this.lockAccount(transaction, operation.input))) return false;
      return update(transaction);
    });
  }

  private async lockAccount(transaction: Knex.Transaction, input: ProviderOperationInput): Promise<boolean> {
    const query = transaction('billing_accounts').where({
      id: input.billingAccountId,
      product_code: input.productCode
    });
    if (transaction.client.config.client === 'pg') query.forUpdate();
    const account = await query.first();

    return Boolean(account && providerOperationAccountEligible(input, {
      generation: Number(account.lifecycle_generation),
      deleted: Boolean(account.deleted_at),
      deletionPending: Boolean(account.deletion_requested_at),
      deletionOperationId: account.deletion_operation_id == null ? null : String(account.deletion_operation_id)
    }));
  }
}

function hash(value: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function date(value: unknown): number {
  if (!value) return 0;
  return value instanceof Date
    ? value.getTime()
    : new Date(typeof value === 'number' ? value : String(value)).getTime();
}
