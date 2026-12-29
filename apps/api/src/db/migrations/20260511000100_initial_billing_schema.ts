import type { Knex } from 'knex';
import { jsonColumn, stringifyJson } from '../knex.js';

function timestamps(table: Knex.CreateTableBuilder, knex: Knex): void {
  table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
}

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('billing_products', (table) => {
    table.increments('id').primary();
    table.string('product_code', 120).notNullable().unique();
    table.string('name', 240).notNullable();
    table.text('description');
    table.string('default_provider', 40).notNullable().defaultTo('stripe');
    table.boolean('enabled').notNullable().defaultTo(true);
    timestamps(table, knex);
  });

  await knex.schema.createTable('billing_plans', (table) => {
    table.increments('id').primary();
    table.string('product_code', 120).notNullable().references('product_code').inTable('billing_products').onDelete('CASCADE');
    table.string('plan_code', 120).notNullable();
    table.string('display_name', 240).notNullable();
    table.text('description');
    table.string('billing_interval', 40).notNullable();
    table.string('purchase_entitlement_policy', 80).notNullable().defaultTo('manual_review');
    table.string('dispute_entitlement_policy', 80).notNullable().defaultTo('manual_review');
    table.boolean('public').notNullable().defaultTo(true);
    table.integer('sort_order').notNullable().defaultTo(0);
    table.boolean('enabled').notNullable().defaultTo(true);
    timestamps(table, knex);
    table.unique(['product_code', 'plan_code']);
  });

  await knex.schema.createTable('billing_plan_provider_prices', (table) => {
    table.increments('id').primary();
    table.string('product_code', 120).notNullable();
    table.string('plan_code', 120).notNullable();
    table.string('provider', 40).notNullable();
    table.string('price_variant_code', 120).notNullable().defaultTo('default');
    table.string('provider_product_id', 240);
    table.string('provider_price_id', 240).notNullable();
    table.string('lookup_key', 240);
    table.string('currency', 12).notNullable().defaultTo('usd');
    table.integer('unit_amount');
    table.boolean('active').notNullable().defaultTo(true);
    jsonColumn(table, 'metadata_json').notNullable().defaultTo(stringifyJson({}));
    table.timestamp('last_synced_at');
    timestamps(table, knex);
    table.unique(['product_code', 'plan_code', 'provider', 'price_variant_code', 'currency']);
    table.unique(['provider', 'provider_price_id']);
  });

  await knex.schema.createTable('billing_entitlements', (table) => {
    table.increments('id').primary();
    table.string('product_code', 120).notNullable();
    table.string('plan_code', 120).notNullable();
    table.string('feature_key', 160).notNullable();
    table.string('value_type', 40).notNullable();
    jsonColumn(table, 'value_json').notNullable();
    timestamps(table, knex);
    table.unique(['product_code', 'plan_code', 'feature_key']);
  });

  await knex.schema.createTable('billing_accounts', (table) => {
    table.increments('id').primary();
    table.string('product_code', 120).notNullable();
    table.string('external_account_id', 240).notNullable();
    table.string('external_account_type', 40).notNullable();
    table.string('email', 320);
    table.string('display_name', 240);
    timestamps(table, knex);
    table.unique(['product_code', 'external_account_id']);
  });

  await knex.schema.createTable('billing_provider_customers', (table) => {
    table.increments('id').primary();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.string('provider', 40).notNullable();
    table.string('provider_customer_id', 240).notNullable();
    timestamps(table, knex);
    table.unique(['billing_account_id', 'provider']);
    table.unique(['provider', 'provider_customer_id']);
  });

  await knex.schema.createTable('billing_subscriptions', (table) => {
    table.increments('id').primary();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.string('product_code', 120).notNullable();
    table.string('plan_code', 120).notNullable();
    table.string('provider', 40).notNullable();
    table.string('provider_subscription_id', 240).notNullable();
    table.string('status', 60).notNullable();
    table.timestamp('current_period_start');
    table.timestamp('current_period_end');
    table.boolean('cancel_at_period_end').notNullable().defaultTo(false);
    table.timestamp('trial_start');
    table.timestamp('trial_end');
    table.string('raw_provider_status', 120);
    jsonColumn(table, 'metadata_json').notNullable().defaultTo(stringifyJson({}));
    timestamps(table, knex);
    table.unique(['provider', 'provider_subscription_id']);
  });

  await knex.schema.createTable('billing_provider_events', (table) => {
    table.increments('id').primary();
    table.string('provider', 40).notNullable();
    table.string('provider_event_id', 240).notNullable();
    table.string('event_type', 160).notNullable();
    jsonColumn(table, 'payload_json').notNullable();
    table.string('processing_status', 40).notNullable().defaultTo('received');
    table.integer('attempt_count').notNullable().defaultTo(0);
    table.timestamp('processing_started_at');
    table.timestamp('last_attempt_at');
    table.timestamp('locked_until');
    table.timestamp('received_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('processed_at');
    table.text('error_message');
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.unique(['provider', 'provider_event_id']);
  });

  await knex.schema.createTable('billing_provider_event_attempts', (table) => {
    table.increments('id').primary();
    table.integer('provider_event_id').notNullable().references('id').inTable('billing_provider_events').onDelete('CASCADE');
    table.string('triggered_by', 80).notNullable();
    table.string('status', 40).notNullable();
    table.timestamp('started_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('completed_at');
    table.text('error_message');
    jsonColumn(table, 'metadata_json').notNullable().defaultTo(stringifyJson({}));
  });

  await knex.schema.createTable('billing_service_clients', (table) => {
    table.increments('id').primary();
    table.string('client_id', 160).notNullable().unique();
    table.string('client_secret_hash', 320).notNullable();
    table.string('product_code', 120).notNullable();
    jsonColumn(table, 'allowed_scopes_json').notNullable().defaultTo(stringifyJson([]));
    table.boolean('enabled').notNullable().defaultTo(true);
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('rotated_at');
  });

  await knex.schema.createTable('billing_service_identities', (table) => {
    table.increments('id').primary();
    table.string('issuer', 80).notNullable();
    table.string('external_client_id', 240).notNullable();
    table.string('external_subject', 240);
    table.string('display_name', 240).notNullable();
    table.string('product_code', 120).notNullable();
    jsonColumn(table, 'allowed_scopes_json').notNullable().defaultTo(stringifyJson([]));
    table.boolean('enabled').notNullable().defaultTo(true);
    timestamps(table, knex);
    table.unique(['issuer', 'external_client_id']);
  });

  await knex.schema.createTable('billing_admin_audit_logs', (table) => {
    table.increments('id').primary();
    table.string('admin_subject', 240).notNullable();
    table.string('admin_email', 320);
    table.string('action', 160).notNullable();
    table.string('resource_type', 160).notNullable();
    table.string('resource_id', 240);
    jsonColumn(table, 'before_json').notNullable().defaultTo(stringifyJson(null));
    jsonColumn(table, 'after_json').notNullable().defaultTo(stringifyJson(null));
    table.string('ip_address', 80);
    table.string('user_agent', 512);
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('billing_admin_audit_logs');
  await knex.schema.dropTableIfExists('billing_service_identities');
  await knex.schema.dropTableIfExists('billing_service_clients');
  await knex.schema.dropTableIfExists('billing_provider_event_attempts');
  await knex.schema.dropTableIfExists('billing_provider_events');
  await knex.schema.dropTableIfExists('billing_subscriptions');
  await knex.schema.dropTableIfExists('billing_provider_customers');
  await knex.schema.dropTableIfExists('billing_accounts');
  await knex.schema.dropTableIfExists('billing_entitlements');
  await knex.schema.dropTableIfExists('billing_plan_provider_prices');
  await knex.schema.dropTableIfExists('billing_plans');
  await knex.schema.dropTableIfExists('billing_products');
}
