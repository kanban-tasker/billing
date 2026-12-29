import type { Knex } from 'knex';

const hostedProviderTables = [
  'billing_subscriptions',
  'billing_purchases',
  'billing_provider_events',
  'billing_purchase_events',
  'billing_payment_attempts',
  'billing_reconciliation_items'
];

export async function up(knex: Knex): Promise<void> {
  for (const tableName of hostedProviderTables) {
    if (!await knex.schema.hasTable(tableName) || !await knex.schema.hasColumn(tableName, 'provider_environment')) {
      continue;
    }
    await knex(tableName)
      .whereIn('provider', ['stripe', 'paypal'])
      .whereNull('provider_environment')
      .update({ provider_environment: 'default' });
  }
}

export async function down(_knex: Knex): Promise<void> {
  // Forward-only canonicalization: restoring ambiguous NULL environments would
  // make persisted hosted-provider records unsafe to match again.
}
