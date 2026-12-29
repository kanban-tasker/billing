import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import type { AccountUpsertInput } from '../../application/AccountDtos.js';
import type { BillingAccountListFilters } from '../../domain/BillingAccountRepository.js';
import { conflict } from '../../../../http/errors.js';

@injectable()
export class AccountDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  listRecent(filters: BillingAccountListFilters = {}, limit = 500): Promise<Record<string, unknown>[]> {
    const query = this.db('billing_accounts').orderBy('updated_at', 'desc').limit(limit);
    if (filters.productCode) {
      query.where('product_code', filters.productCode);
    }
    if (filters.search) {
      const search = `%${filters.search}%`;
      query.andWhere((builder) => {
        builder
          .where('external_account_id', 'like', search)
          .orWhere('email', 'like', search)
          .orWhere('display_name', 'like', search);
      });
    }
    return query;
  }

  find(productCode: string, accountId: string): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_accounts').where({ product_code: productCode, external_account_id: accountId }).first();
  }

  findById(id: number): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_accounts').where({ id }).first();
  }

  async upsert(input: AccountUpsertInput): Promise<Record<string, unknown>> {
    return this.db.transaction(async (transaction) => {
      await transaction('billing_accounts')
        .insert({
          product_code: input.productCode,
          external_account_id: input.accountId,
          external_account_type: input.accountType,
          email: input.email ?? null,
          display_name: input.displayName ?? null
        })
        .onConflict(['product_code', 'external_account_id'])
        .ignore();

      const query = transaction('billing_accounts').where({
        product_code: input.productCode,
        external_account_id: input.accountId
      });
      if (transaction.client.config.client === 'pg') query.forUpdate();
      const current = await query.first();

      if (current.deletion_requested_at || current.deletion_operation_id) {
        conflict('Account deletion is still in progress.', 'account_deletion_pending');
      }

      if (current.deleted_at) {
        await transaction('billing_checkout_sessions')
          .where({ billing_account_id: current.id })
          .update({ status: 'account_deleted', updated_at: transaction.fn.now() });
      }
      const update = transaction('billing_accounts')
        .where({ id: current.id })
        .update({
          external_account_type: input.accountType,
          email: input.email ?? current.email,
          display_name: input.displayName ?? current.display_name,
          ...(current.deleted_at ? { lifecycle_generation: transaction.raw('lifecycle_generation + 1') } : {}),
          deleted_at: null,
          contact_deleted_at: null,
          updated_at: transaction.fn.now()
        });
      if (transaction.client.config.client === 'pg') {
        const [account] = await update.returning('*');
        return account;
      }
      await update;
      return transaction('billing_accounts').where({ id: current.id }).first() as Promise<Record<string, unknown>>;
    });
  }

  async markDeletedAndAnonymize(input: {
    productCode: string;
    accountId: string;
    accountType?: string | undefined;
  }): Promise<Record<string, unknown> | undefined> {
    const existing = await this.find(input.productCode, input.accountId);
    if (!existing) {
      return undefined;
    }

    await this.db('billing_accounts')
      .where({ id: existing.id })
      .update({
        external_account_type: input.accountType ?? existing.external_account_type,
        email: null,
        display_name: null,
        deleted_at: existing.deleted_at ?? this.db.fn.now(),
        contact_deleted_at: existing.contact_deleted_at ?? this.db.fn.now(),
        updated_at: this.db.fn.now()
      });
    return this.db('billing_accounts').where({ id: existing.id }).first() as Promise<Record<string, unknown>>;
  }
}
