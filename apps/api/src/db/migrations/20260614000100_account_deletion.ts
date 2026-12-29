import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('billing_accounts', (table) => {
    table.timestamp('deleted_at').nullable();
    table.timestamp('contact_deleted_at').nullable();
  });

  await knex.schema.alterTable('billing_subscriptions', (table) => {
    table.index(['billing_account_id', 'status'], 'idx_billing_subscriptions_account_status');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('billing_subscriptions', (table) => {
    table.dropIndex(['billing_account_id', 'status'], 'idx_billing_subscriptions_account_status');
  });

  await knex.schema.alterTable('billing_accounts', (table) => {
    table.dropColumn('contact_deleted_at');
    table.dropColumn('deleted_at');
  });
}
