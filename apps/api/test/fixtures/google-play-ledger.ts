import type { Knex } from 'knex';

export async function createGooglePlayLedgerFixture(db: Knex): Promise<void> {
  await db.schema.createTable('billing_purchases', table => {
    table.string('provider');
    table.string('provider_checkout_session_id');
    table.integer('billing_account_id');
    table.string('product_code');
    table.string('provider_environment');
    table.string('status');
  });
  await db.schema.createTable('billing_credit_grants', table => {
    table.integer('billing_account_id');
    table.string('product_code');
    table.string('source_id');
    table.string('source_provider');
    table.string('source_type');
    table.string('grant_type');
    table.integer('original_amount');
  });
}
