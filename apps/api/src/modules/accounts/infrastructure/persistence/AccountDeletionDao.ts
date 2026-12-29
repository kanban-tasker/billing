import { inject, injectable } from 'inversify';
import type { Knex } from 'knex';
import { TYPES } from '../../../../di/types.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { JobDao } from '../../../jobs/infrastructure/persistence/JobDao.js';
import { configService } from '../../../../config.js';
import { randomUUID } from 'node:crypto';
import type {
  AccountDeletionAcceptance,
  AccountDeletionClaim,
  AccountDeletionIdentity,
  AccountDeletionStage
} from '../../domain/AccountDeletionRepository.js';

const TABLE = 'billing_account_deletions';
type Row = Record<string, unknown>;

export type DeletionAcceptanceRow =
  | { status: 'accepted' | 'existing'; row: Row }
  | { status: 'conflict' };

@injectable()
export class AccountDeletionDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  async accept(input: AccountDeletionAcceptance): Promise<DeletionAcceptanceRow> {
    return this.acceptOwned(input);
  }

  async acceptLegacy(input: Omit<AccountDeletionAcceptance, 'operationId'>): Promise<DeletionAcceptanceRow> {
    return this.acceptOwned({ ...input, operationId: `legacy-${randomUUID()}` });
  }

  private async acceptOwned(input: AccountDeletionAcceptance): Promise<DeletionAcceptanceRow> {
    return this.db.transaction(async (transaction) => {
      await transaction('billing_accounts').insert({
        product_code: input.productCode,
        external_account_id: input.accountId,
        external_account_type: input.accountType
      }).onConflict(['product_code', 'external_account_id']).ignore();

      const account = await this.lockAccount(transaction, input);

      if (!account)
        throw new Error('Account deletion admission could not resolve its account.');

      const existing = await transaction(TABLE).where({ operation_id: input.operationId }).first();

      if (existing)
        return this.matchExisting(existing, input, Number(account.id));

      const previous = await transaction(TABLE).where({
        billing_account_id: account.id,
        account_generation: account.lifecycle_generation
      }).first();

      // Old and new callers join the same generation's immutable accepted request.
      if (previous)
        return this.matchExisting(previous, input, Number(account.id));

      if (account.deletion_operation_id || account.deletion_requested_at)
        return { status: 'conflict' };

      const now = await new WorkLeaseDao(transaction).now();

      const row = {
        operation_id: input.operationId,
        product_code: input.productCode,
        billing_account_id: account.id,
        account_generation: account.lifecycle_generation,
        request_fingerprint: input.fingerprint,
        workflow_version: 1,
        stage: 'snapshot_subscriptions',
        status: 'pending',
        retry_after: now,
        created_at: now,
        updated_at: now
      };

      const inserted = await transaction(TABLE).insert(row).onConflict('operation_id').ignore().returning('operation_id');

      if (inserted.length !== 1)
        return { status: 'conflict' };

      await transaction('billing_accounts').where({ id: account.id }).update({
        deletion_requested_at: now,
        deletion_operation_id: input.operationId,
        deleted_at: account.deleted_at ?? now,
        updated_at: now
      });
      await new JobDao(transaction).enqueue(configService.getString('jobs.queue.name'), {
        jobId: `account-deletion:${input.operationId}`,
        jobType: 'account-deletion.recover',
        maxAttempts: 5,
        payload: { productCode: input.productCode, accountId: input.accountId, operationId: input.operationId }
      });

      return { status: 'accepted', row };
    });
  }

  private matchExisting(row: Row, input: AccountDeletionAcceptance, accountId: number): DeletionAcceptanceRow {
    return row.product_code === input.productCode && Number(row.billing_account_id) === accountId &&
      row.request_fingerprint === input.fingerprint
      ? { status: 'existing', row }
      : { status: 'conflict' };
  }

  async find(identity: AccountDeletionIdentity): Promise<Row | undefined> {
    return this.db(`${TABLE} as deletion`)
      .join('billing_accounts as account', 'account.id', 'deletion.billing_account_id')
      .where({
        'deletion.operation_id': identity.operationId,
        'deletion.product_code': identity.productCode,
        'account.product_code': identity.productCode,
        'account.external_account_id': identity.accountId
      })
      .select('deletion.*').first();
  }

  async readCanceledSubscriptions(identity: AccountDeletionIdentity): Promise<Row[] | null> {
    const operation = await this.find(identity);

    if (!operation || !['ready_for_product_confirmation', 'completed'].includes(String(operation.status)))
      return null;

    // Completed provider results are immutable. Never substitute the current subscription table,
    // which may describe a later lifecycle generation rather than this accepted operation.
    return this.db('billing_account_deletion_steps')
      .where({ deletion_operation_id: identity.operationId, kind: 'subscription.cancel', status: 'succeeded' })
      .whereNull('warning_code').orderBy('id').select('provider', 'result_json');
  }

  async claim(operationId: string, owner: string): Promise<AccountDeletionClaim | null> {
    return this.db.transaction(async (transaction) => {
      const row = await transaction(TABLE).where({ operation_id: operationId, workflow_version: 1 }).first();

      if (!row || !await this.lockPendingAccount(transaction, row))
        return null;

      if (!['snapshot_subscriptions', 'snapshot_customers', 'provider_cleanup', 'local_cleanup'].includes(String(row.stage)))
        return null;

      const leases = new WorkLeaseDao(transaction);
      const lease = await leases.issue(owner);

      const updated = await transaction(TABLE)
        .where({ operation_id: operationId, workflow_version: 1 })
        .whereIn('status', ['pending', 'processing'])
        .where(leases.timestampExpression('retry_after'), '<=', leases.nowExpression())
        .andWhere((query) => {
          query.whereNull('locked_until')
            .orWhere(leases.timestampExpression('locked_until'), '<=', leases.nowExpression());
        })
        .update({
          status: 'processing',
          claim_token: lease.token,
          locked_by: lease.owner,
          locked_until: lease.expiresAt,
          attempts: transaction.raw('attempts + 1'),
          updated_at: leases.nowExpression()
        });

      return updated === 1 ? {
        operationId,
        productCode: String(row.product_code),
        billingAccountId: Number(row.billing_account_id),
        accountGeneration: Number(row.account_generation),
        stage: row.stage as AccountDeletionStage,
        lease
      } : null;
    });
  }

  async renew(claim: AccountDeletionClaim): Promise<boolean> {
    return this.transition(claim, (transaction) => new WorkLeaseDao(transaction)
      .renew(TABLE, { operation_id: claim.operationId }, claim.lease));
  }

  async defer(claim: AccountDeletionClaim, delayMs: number, failureCode: string | null): Promise<boolean> {
    if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 86_400_000 ||
      (failureCode != null && !/^[a-z][a-z0-9_]{0,119}$/.test(failureCode))) {
      throw new Error('Account deletion retry is invalid.');
    }

    return this.transition(claim, async (transaction) => {
      const now = await new WorkLeaseDao(transaction).now();

      const changed = await this.owned(transaction, claim).update({
        status: 'pending',
        retry_after: new Date(now.getTime() + delayMs),
        failure_code: failureCode,
        claim_token: null,
        locked_by: null,
        locked_until: null,
        updated_at: new WorkLeaseDao(transaction).nowExpression()
      });

      return changed === 1;
    });
  }

  async confirmProductDeletion(identity: AccountDeletionIdentity): Promise<boolean> {
    return this.db.transaction(async (transaction) => {
      const account = await this.lockAccount(transaction, identity);

      if (!account)
        return false;

      const row = await transaction(TABLE).where({
        operation_id: identity.operationId,
        billing_account_id: account.id,
        product_code: identity.productCode
      }).first();

      if (!row)
        return false;

      if (row.status === 'completed')
        return true;

      if (row.status !== 'ready_for_product_confirmation' || !this.matchesPendingAccount(account, row))
        return false;

      const now = await new WorkLeaseDao(transaction).now();

      const changed = await transaction('billing_accounts').where({
        id: account.id,
        lifecycle_generation: row.account_generation,
        deletion_operation_id: identity.operationId
      }).whereNotNull('deletion_requested_at').update({
        deletion_requested_at: null,
        deletion_operation_id: null,
        updated_at: now
      });

      if (changed !== 1)
        return false;

      await transaction(TABLE).where({ operation_id: identity.operationId }).update({
        status: 'completed',
        stage: 'completed',
        completed_at: now,
        updated_at: now
      });

      return true;
    });
  }

  private async transition(
    claim: AccountDeletionClaim,
    work: (transaction: Knex.Transaction) => Promise<boolean>
  ): Promise<boolean> {
    return this.db.transaction(async (transaction) => {
      const row = await transaction(TABLE).where({ operation_id: claim.operationId }).first();

      if (!row || Number(row.billing_account_id) !== claim.billingAccountId ||
        Number(row.account_generation) !== claim.accountGeneration || row.product_code !== claim.productCode ||
        !await this.lockPendingAccount(transaction, row))
        return false;

      return work(transaction);
    });
  }

  private owned(transaction: Knex.Transaction, claim: AccountDeletionClaim) {
    return new WorkLeaseDao(transaction).owned(TABLE, { operation_id: claim.operationId }, claim.lease);
  }

  private async lockAccount(transaction: Knex.Transaction, identity: AccountDeletionIdentity): Promise<Row | undefined> {
    const query = transaction('billing_accounts').where({
      product_code: identity.productCode,
      external_account_id: identity.accountId
    });

    if (transaction.client.config.client === 'pg')
      query.forUpdate();

    return query.first();
  }

  private async lockPendingAccount(transaction: Knex.Transaction, row: Row): Promise<boolean> {
    const query = transaction('billing_accounts').where({ id: row.billing_account_id, product_code: row.product_code });

    if (transaction.client.config.client === 'pg')
      query.forUpdate();

    const account = await query.first();

    return Boolean(account && this.matchesPendingAccount(account, row));
  }

  private matchesPendingAccount(account: Row, row: Row): boolean {
    return Boolean(account.deleted_at && account.deletion_requested_at &&
      account.deletion_operation_id === row.operation_id &&
      Number(account.lifecycle_generation) === Number(row.account_generation));
  }
}
