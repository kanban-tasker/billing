import type { Knex } from 'knex';

function timestamps(table: Knex.CreateTableBuilder, knex: Knex): void {
  table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
}

async function addProviderEnvironment(knex: Knex, tableName: string): Promise<void> {
  if (!await knex.schema.hasTable(tableName) || await knex.schema.hasColumn(tableName, 'provider_environment')) {
    return;
  }

  const hasProviderColumn = await knex.schema.hasColumn(tableName, 'provider');
  await knex.schema.alterTable(tableName, (table) => {
    // Compatibility phase: Apple and Google rows are backfilled only after their
    // signed/provider metadata has been re-verified. A later migration makes
    // this non-null and replaces the legacy uniqueness constraints.
    table.string('provider_environment', 24).nullable();
    table.index(
      hasProviderColumn ? ['provider', 'provider_environment'] : ['provider_environment'],
      `ix_${tableName.replace('billing_', '')}_provider_env`
    );
  });
}

async function dropProviderEnvironment(knex: Knex, tableName: string): Promise<void> {
  if (!await knex.schema.hasTable(tableName) || !await knex.schema.hasColumn(tableName, 'provider_environment')) {
    return;
  }

  await knex.schema.alterTable(tableName, (table) => {
    table.dropColumn('provider_environment');
  });
}

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('billing_plan_access_grants', (table) => {
    table.increments('id').primary();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.string('product_code', 120).notNullable();
    table.string('plan_code', 120).notNullable();
    table.string('grant_type', 40).notNullable();
    table.string('store_context', 40).nullable();
    table.string('status', 24).notNullable().defaultTo('active');
    table.timestamp('starts_at').notNullable();
    table.timestamp('expires_at').notNullable();
    table.string('reason_code', 80).notNullable();
    table.string('safe_note', 500).nullable();
    table.string('idempotency_key', 240).notNullable();
    table.integer('version').notNullable().defaultTo(1);
    table.string('created_by_subject', 240).notNullable();
    table.timestamp('revoked_at').nullable();
    table.string('revoked_by_subject', 240).nullable();
    table.string('revocation_reason_code', 80).nullable();
    timestamps(table, knex);
    table.unique(['product_code', 'idempotency_key'], { indexName: 'uq_plan_access_grant_idempotency' });
    table.index(['billing_account_id', 'product_code', 'status', 'starts_at', 'expires_at'], 'ix_plan_access_grants_effective');
    table.index(['expires_at', 'status'], 'ix_plan_access_grants_expiry');
  });

  await knex.schema.createTable('billing_test_purchase_authorizations', (table) => {
    table.increments('id').primary();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.string('product_code', 120).notNullable();
    table.string('provider', 40).notNullable();
    table.string('provider_environment', 24).notNullable();
    table.string('provider_product_id', 240).notNullable();
    table.string('purchase_kind', 24).notNullable();
    table.timestamp('valid_from').notNullable();
    table.timestamp('expires_at').notNullable();
    table.string('status', 24).notNullable().defaultTo('active');
    table.integer('max_distinct_transactions').notNullable();
    table.string('batch_id', 120).notNullable();
    table.string('reason_code', 80).notNullable();
    table.string('idempotency_key', 240).notNullable();
    table.integer('version').notNullable().defaultTo(1);
    table.string('created_by_subject', 240).notNullable();
    table.timestamp('revoked_at').nullable();
    table.string('revoked_by_subject', 240).nullable();
    table.string('revocation_reason_code', 80).nullable();
    timestamps(table, knex);
    table.unique(['product_code', 'idempotency_key'], { indexName: 'uq_test_purchase_auth_idempotency' });
    table.index([
      'billing_account_id',
      'product_code',
      'provider',
      'provider_environment',
      'provider_product_id',
      'purchase_kind',
      'status'
    ], 'ix_test_purchase_auth_match');
    table.index(['expires_at', 'status'], 'ix_test_purchase_auth_expiry');
  });

  await knex.schema.createTable('billing_apple_account_links', (table) => {
    table.increments('id').primary();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.string('product_code', 120).notNullable();
    table.string('bundle_id', 240).notNullable();
    table.string('provider_environment', 24).notNullable();
    table.string('app_account_token', 36).notNullable();
    timestamps(table, knex);
    table.unique(['billing_account_id', 'bundle_id', 'provider_environment'], { indexName: 'uq_apple_link_account_bundle_env' });
    table.unique(['bundle_id', 'provider_environment', 'app_account_token'], { indexName: 'uq_apple_link_bundle_env_token' });
  });

  await knex.schema.createTable('billing_test_purchase_consumptions', (table) => {
    table.increments('id').primary();
    table.integer('authorization_id').notNullable().references('id').inTable('billing_test_purchase_authorizations').onDelete('CASCADE');
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.string('provider', 40).notNullable();
    table.string('provider_environment', 24).notNullable();
    table.string('provider_product_id', 240).notNullable();
    table.string('purchase_kind', 24).notNullable();
    table.string('provider_transaction_key', 240).notNullable();
    table.integer('purchase_id').nullable().references('id').inTable('billing_purchases').onDelete('SET NULL');
    table.integer('subscription_id').nullable().references('id').inTable('billing_subscriptions').onDelete('SET NULL');
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.unique(['provider', 'provider_environment', 'provider_transaction_key'], { indexName: 'uq_test_purchase_consumption_transaction' });
    table.index(['authorization_id', 'purchase_kind'], 'ix_test_purchase_consumption_authorization');
  });

  for (const tableName of [
    'billing_subscriptions',
    'billing_purchases',
    'billing_provider_events',
    'billing_purchase_events',
    'billing_payment_attempts',
    'billing_reconciliation_items',
    'billing_google_play_purchase_tokens'
  ]) {
    await addProviderEnvironment(knex, tableName);
  }

  // Provider environments that are not cryptographically classified are
  // intentionally left null. Stripe and PayPal do not have sandbox artifacts
  // mixed into production state, so their compatibility value is deterministic.
  for (const tableName of [
    'billing_subscriptions',
    'billing_purchases',
    'billing_provider_events',
    'billing_purchase_events',
    'billing_payment_attempts',
    'billing_reconciliation_items'
  ]) {
    if (await knex.schema.hasTable(tableName)) {
      await knex(tableName)
        .whereIn('provider', ['stripe', 'paypal'])
        .whereNull('provider_environment')
        .update({ provider_environment: 'default' });
    }
  }
}

export async function down(knex: Knex): Promise<void> {
  for (const tableName of [
    'billing_google_play_purchase_tokens',
    'billing_reconciliation_items',
    'billing_payment_attempts',
    'billing_purchase_events',
    'billing_provider_events',
    'billing_purchases',
    'billing_subscriptions'
  ]) {
    await dropProviderEnvironment(knex, tableName);
  }

  await knex.schema.dropTableIfExists('billing_test_purchase_consumptions');
  await knex.schema.dropTableIfExists('billing_apple_account_links');
  await knex.schema.dropTableIfExists('billing_test_purchase_authorizations');
  await knex.schema.dropTableIfExists('billing_plan_access_grants');
}
