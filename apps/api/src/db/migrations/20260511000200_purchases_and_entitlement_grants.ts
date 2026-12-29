import type { Knex } from 'knex';
import { jsonColumn, stringifyJson } from '../knex.js';

function timestamps(table: Knex.CreateTableBuilder, knex: Knex): void {
  table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
}

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('billing_purchases', (table) => {
    table.increments('id').primary();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.string('product_code', 120).notNullable();
    table.string('plan_code', 120).notNullable();
    table.string('provider', 40).notNullable();
    table.string('provider_checkout_session_id', 240).notNullable();
    table.string('provider_payment_intent_id', 240);
    table.string('provider_charge_id', 240);
    table.string('status', 60).notNullable().defaultTo('pending');
    table.string('checkout_mode', 40).notNullable().defaultTo('payment');
    table.string('price_variant_code', 120).notNullable().defaultTo('default');
    table.integer('amount');
    table.integer('refunded_amount').notNullable().defaultTo(0);
    table.integer('disputed_amount').notNullable().defaultTo(0);
    table.string('refund_status', 80);
    table.string('dispute_status', 80);
    table.string('currency', 12).notNullable().defaultTo('usd');
    jsonColumn(table, 'metadata_json').notNullable().defaultTo(stringifyJson({}));
    timestamps(table, knex);
    table.unique(['provider', 'provider_checkout_session_id']);
    table.index(['billing_account_id', 'product_code', 'status']);
    table.index(['provider', 'provider_payment_intent_id']);
    table.index(['provider', 'provider_charge_id']);
  });

  await knex.schema.createTable('billing_purchase_events', (table) => {
    table.increments('id').primary();
    table.integer('purchase_id').notNullable().references('id').inTable('billing_purchases').onDelete('CASCADE');
    table.string('provider', 40).notNullable();
    table.string('provider_event_id', 240);
    table.string('provider_object_id', 240).notNullable();
    table.string('lifecycle_type', 80).notNullable();
    table.string('event_type', 160).notNullable();
    table.string('status', 80).notNullable();
    table.integer('amount');
    table.string('currency', 12).notNullable().defaultTo('usd');
    jsonColumn(table, 'metadata_json').notNullable().defaultTo(stringifyJson({}));
    timestamps(table, knex);
    table.unique(['provider', 'provider_object_id', 'lifecycle_type']);
    table.index(['purchase_id', 'lifecycle_type']);
  });

  await knex.schema.createTable('billing_entitlement_grants', (table) => {
    table.increments('id').primary();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.integer('purchase_id').notNullable().references('id').inTable('billing_purchases').onDelete('CASCADE');
    table.string('product_code', 120).notNullable();
    table.string('feature_key', 160).notNullable();
    table.string('value_type', 40).notNullable();
    jsonColumn(table, 'value_json').notNullable();
    table.string('source', 80).notNullable().defaultTo('purchase');
    table.string('source_provider', 40);
    table.string('source_provider_object_id', 240);
    table.string('status', 80).notNullable().defaultTo('active');
    table.timestamp('revoked_at');
    table.text('revocation_reason');
    timestamps(table, knex);
    table.unique(['purchase_id', 'feature_key']);
    table.index(['billing_account_id', 'product_code']);
  });

  await knex.schema.createTable('billing_checkout_sessions', (table) => {
    table.increments('id').primary();
    table.string('checkout_request_id', 80).notNullable().unique();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.string('product_code', 120).notNullable();
    table.string('plan_code', 120).notNullable();
    table.string('provider', 40).notNullable();
    table.string('price_variant_code', 120).notNullable().defaultTo('default');
    table.string('currency', 12).notNullable().defaultTo('usd');
    table.string('checkout_mode', 40).notNullable();
    table.string('caller_idempotency_key', 255);
    table.string('request_hash', 128).notNullable();
    table.string('provider_idempotency_key', 255).notNullable();
    table.string('provider_session_id', 240);
    table.text('checkout_url');
    table.string('status', 80).notNullable().defaultTo('pending');
    table.timestamp('expires_at');
    table.timestamp('expired_at');
    table.timestamp('last_checked_at');
    jsonColumn(table, 'request_json').notNullable().defaultTo(stringifyJson({}));
    timestamps(table, knex);
    table.unique(['product_code', 'caller_idempotency_key']);
    table.unique(['provider', 'provider_idempotency_key']);
    table.index(['provider', 'provider_session_id']);
    table.index(['billing_account_id', 'product_code', 'status']);
  });

  await knex.schema.createTable('billing_jobs', (table) => {
    table.increments('id').primary();
    table.string('job_id', 120).notNullable().unique();
    table.string('queue_name', 120).notNullable().defaultTo('billing');
    table.string('job_type', 160).notNullable();
    jsonColumn(table, 'payload_json').notNullable().defaultTo(stringifyJson({}));
    table.string('status', 80).notNullable().defaultTo('queued');
    table.integer('attempts').notNullable().defaultTo(0);
    table.integer('max_attempts').notNullable().defaultTo(5);
    table.timestamp('run_after').notNullable().defaultTo(knex.fn.now());
    table.timestamp('locked_at');
    table.string('locked_by', 160);
    table.timestamp('completed_at');
    table.text('last_error');
    timestamps(table, knex);
    table.index(['queue_name', 'status', 'run_after']);
    table.index(['job_type', 'status']);
  });

  await knex.schema.createTable('billing_payment_attempts', (table) => {
    table.increments('id').primary();
    table.integer('billing_account_id').references('id').inTable('billing_accounts').onDelete('SET NULL');
    table.string('product_code', 120);
    table.string('plan_code', 120);
    table.string('provider', 40).notNullable();
    table.string('provider_invoice_id', 240);
    table.string('provider_payment_intent_id', 240);
    table.string('provider_subscription_id', 240);
    table.string('status', 80).notNullable();
    table.integer('amount_due');
    table.integer('amount_paid');
    table.string('currency', 12).notNullable().defaultTo('usd');
    table.text('failure_reason');
    table.timestamp('attempted_at');
    jsonColumn(table, 'metadata_json').notNullable().defaultTo(stringifyJson({}));
    timestamps(table, knex);
    table.unique(['provider', 'provider_invoice_id']);
    table.index(['billing_account_id', 'status']);
    table.index(['provider', 'provider_subscription_id']);
  });

  await knex.schema.createTable('billing_reconciliation_runs', (table) => {
    table.increments('id').primary();
    table.string('provider', 40).notNullable();
    table.string('status', 80).notNullable().defaultTo('running');
    table.boolean('repair').notNullable().defaultTo(false);
    table.timestamp('started_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('completed_at');
    table.integer('checked_count').notNullable().defaultTo(0);
    table.integer('drift_count').notNullable().defaultTo(0);
    table.integer('repaired_count').notNullable().defaultTo(0);
    table.text('error_message');
    jsonColumn(table, 'metadata_json').notNullable().defaultTo(stringifyJson({}));
  });

  await knex.schema.createTable('billing_reconciliation_items', (table) => {
    table.increments('id').primary();
    table.integer('run_id').notNullable().references('id').inTable('billing_reconciliation_runs').onDelete('CASCADE');
    table.string('provider', 40).notNullable();
    table.string('resource_type', 120).notNullable();
    table.string('provider_resource_id', 240).notNullable();
    table.string('local_resource_id', 240);
    table.string('drift_type', 160).notNullable();
    table.string('action_taken', 160).notNullable().defaultTo('detected');
    jsonColumn(table, 'before_json').notNullable().defaultTo(stringifyJson(null));
    jsonColumn(table, 'after_json').notNullable().defaultTo(stringifyJson(null));
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.index(['run_id', 'drift_type']);
  });

  await knex.schema.createTable('billing_activity_events', (table) => {
    table.increments('id').primary();
    table.string('dedupe_key', 500).notNullable().unique();
    table.string('product_code', 120);
    table.integer('billing_account_id').references('id').inTable('billing_accounts').onDelete('SET NULL');
    table.string('external_account_id', 240);
    table.string('plan_code', 120);
    table.string('provider', 40);
    table.string('activity_type', 80).notNullable();
    table.string('event_type', 160).notNullable();
    table.text('title').notNullable();
    table.text('summary');
    table.string('status', 80).notNullable().defaultTo('processed');
    table.string('severity', 40).notNullable().defaultTo('info');
    table.integer('amount');
    table.string('currency', 12);
    table.string('provider_resource_id', 240);
    table.string('related_resource_type', 120);
    table.string('related_resource_id', 240);
    table.string('provider_dashboard_url', 1024);
    table.timestamp('occurred_at').notNullable().defaultTo(knex.fn.now());
    jsonColumn(table, 'metadata_json').notNullable().defaultTo(stringifyJson({}));
    timestamps(table, knex);
    table.index(['product_code', 'external_account_id', 'occurred_at']);
    table.index(['billing_account_id', 'occurred_at']);
    table.index(['provider', 'activity_type', 'status']);
    table.index(['plan_code', 'activity_type']);
  });

  await knex.schema.createTable('billing_account_timeline_events', (table) => {
    table.increments('id').primary();
    table.string('product_code', 120).notNullable();
    table.integer('billing_account_id').references('id').inTable('billing_accounts').onDelete('SET NULL');
    table.string('external_account_id', 240);
    table.timestamp('event_time').notNullable().defaultTo(knex.fn.now());
    table.string('category', 80).notNullable();
    table.string('event_type', 160).notNullable();
    table.string('provider', 40);
    table.string('provider_resource_id', 240);
    table.string('related_resource_type', 120);
    table.string('related_resource_id', 240);
    table.string('provider_dashboard_url', 1024);
    table.string('severity', 40).notNullable().defaultTo('info');
    table.text('summary').notNullable();
    jsonColumn(table, 'metadata_json').notNullable().defaultTo(stringifyJson({}));
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.index(['product_code', 'external_account_id', 'event_time']);
    table.index(['billing_account_id', 'event_time']);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('billing_account_timeline_events');
  await knex.schema.dropTableIfExists('billing_activity_events');
  await knex.schema.dropTableIfExists('billing_reconciliation_items');
  await knex.schema.dropTableIfExists('billing_reconciliation_runs');
  await knex.schema.dropTableIfExists('billing_payment_attempts');
  await knex.schema.dropTableIfExists('billing_jobs');
  await knex.schema.dropTableIfExists('billing_checkout_sessions');
  await knex.schema.dropTableIfExists('billing_entitlement_grants');
  await knex.schema.dropTableIfExists('billing_purchase_events');
  await knex.schema.dropTableIfExists('billing_purchases');
}
