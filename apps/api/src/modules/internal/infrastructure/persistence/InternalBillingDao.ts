import { conflict } from '../../../../http/errors.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';

@injectable()
export class InternalBillingDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  findProviderCustomer(billingAccountId: number, provider: string): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_provider_customers').where({ billing_account_id: billingAccountId, provider }).first();
  }

  listProviderCustomers(billingAccountId: number): Promise<Record<string, unknown>[]> {
    return this.db('billing_provider_customers').where({ billing_account_id: billingAccountId }).select('*');
  }

  async createProviderCustomer(input: {
    billingAccountId: number;
    provider: string;
    providerCustomerId: string;
  }): Promise<void> {
    await this.db.transaction(async (transaction) => {
      const query = transaction('billing_accounts').where({ id: input.billingAccountId });
      if (transaction.client.config.client === 'pg') query.forUpdate();
      const account = await query.first();
      if (!account || account.deleted_at) conflict('The Billing account was deleted.', 'billing_account_changed');
      await new WorkLeaseDao(transaction).assertExecutionAuthority();
      await transaction('billing_provider_customers')
        .insert({
          billing_account_id: input.billingAccountId,
          provider: input.provider,
          provider_customer_id: input.providerCustomerId
        })
        .onConflict(['billing_account_id', 'provider'])
        .merge({
          provider_customer_id: input.providerCustomerId,
          updated_at: transaction.fn.now()
        });
    });
  }
}
