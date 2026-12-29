import type { Knex } from 'knex';
import { jsonColumn, stringifyJson } from '../knex.js';

function timestamps(table: Knex.CreateTableBuilder, knex: Knex): void {
  table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
}

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('billing_usage_meters', (table) => {
    table.increments('id').primary();
    table.string('meter_code', 120).notNullable().unique();
    table.string('display_name', 240).notNullable();
    table.string('unit_name', 80).notNullable().defaultTo('credits');
    table.boolean('enabled').notNullable().defaultTo(true);
    timestamps(table, knex);
  });

  await knex.schema.createTable('billing_credit_grants', (table) => {
    table.increments('id').primary();
    table.string('grant_id', 120).notNullable().unique();
    table.string('product_code', 120).notNullable();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.string('meter_code', 120).notNullable();
    table.string('grant_type', 80).notNullable();
    table.string('source_provider', 40);
    table.string('source_type', 120);
    table.string('source_id', 240);
    table.integer('original_amount').notNullable();
    table.integer('remaining_amount').notNullable();
    table.timestamp('period_start');
    table.timestamp('period_end');
    table.timestamp('expires_at');
    table.string('status', 60).notNullable().defaultTo('active');
    jsonColumn(table, 'metadata_json').notNullable().defaultTo(stringifyJson({}));
    timestamps(table, knex);
    table.unique(['product_code', 'billing_account_id', 'meter_code', 'grant_type', 'source_type', 'source_id'], {
      indexName: 'uq_credit_grants_source'
    });
    table.index(['product_code', 'billing_account_id', 'meter_code', 'status'], 'ix_credit_grants_lookup');
    table.index(['expires_at', 'status'], 'ix_credit_grants_expiry');
  });

  await knex.schema.createTable('billing_usage_reservations', (table) => {
    table.increments('id').primary();
    table.string('reservation_id', 120).notNullable().unique();
    table.string('product_code', 120).notNullable();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.string('external_account_id', 240).notNullable();
    table.string('meter_code', 120).notNullable();
    table.string('feature_key', 160).notNullable();
    table.integer('reserved_quantity').notNullable();
    table.integer('committed_quantity').notNullable().defaultTo(0);
    table.string('status', 60).notNullable().defaultTo('reserved');
    table.string('idempotency_key', 255).notNullable();
    table.timestamp('expires_at').notNullable();
    table.timestamp('released_at');
    table.text('release_reason');
    jsonColumn(table, 'metadata_json').notNullable().defaultTo(stringifyJson({}));
    timestamps(table, knex);
    table.unique(['product_code', 'billing_account_id', 'idempotency_key'], {
      indexName: 'uq_usage_reservations_idem'
    });
    table.index(['product_code', 'billing_account_id', 'meter_code', 'status'], 'ix_usage_reservations_lookup');
    table.index(['expires_at', 'status'], 'ix_usage_reservations_expiry');
  });

  await knex.schema.createTable('billing_usage_events', (table) => {
    table.string('usage_event_id', 120).primary();
    table.string('product_code', 120).notNullable();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.string('external_account_id', 240).notNullable();
    table.string('meter_code', 120).notNullable();
    table.string('feature_key', 160).notNullable();
    table.integer('quantity').notNullable();
    table.string('source', 80).notNullable().defaultTo('reservation');
    table.string('reservation_id', 120);
    table.string('provider_request_id', 240);
    table.string('model', 160);
    table.integer('input_tokens');
    table.integer('output_tokens');
    table.string('idempotency_key', 255);
    jsonColumn(table, 'metadata_json').notNullable().defaultTo(stringifyJson({}));
    table.timestamp('occurred_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.unique(['product_code', 'billing_account_id', 'idempotency_key'], {
      indexName: 'uq_usage_events_idem'
    });
    table.index(['product_code', 'external_account_id', 'occurred_at'], 'ix_usage_events_account_time');
    table.index(['meter_code', 'feature_key', 'occurred_at'], 'ix_usage_events_feature_time');
  });

  await knex.schema.createTable('billing_usage_period_balances', (table) => {
    table.increments('id').primary();
    table.string('product_code', 120).notNullable();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.string('meter_code', 120).notNullable();
    table.timestamp('period_start');
    table.timestamp('period_end');
    table.integer('granted').notNullable().defaultTo(0);
    table.integer('used').notNullable().defaultTo(0);
    table.integer('reserved').notNullable().defaultTo(0);
    table.integer('remaining').notNullable().defaultTo(0);
    timestamps(table, knex);
    table.unique(['product_code', 'billing_account_id', 'meter_code', 'period_start', 'period_end'], {
      indexName: 'uq_usage_period_balances_period'
    });
  });

  await knex.schema.createTable('billing_usage_daily_summaries', (table) => {
    table.increments('id').primary();
    table.string('product_code', 120).notNullable();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.string('meter_code', 120).notNullable();
    table.string('feature_key', 160);
    table.date('summary_date').notNullable();
    table.integer('quantity').notNullable().defaultTo(0);
    table.integer('event_count').notNullable().defaultTo(0);
    timestamps(table, knex);
    table.unique(['product_code', 'billing_account_id', 'meter_code', 'feature_key', 'summary_date'], {
      indexName: 'uq_usage_daily_summaries_day'
    });
    table.index(['product_code', 'billing_account_id', 'summary_date'], 'ix_usage_daily_summaries_account_day');
  });

  await knex.schema.createTable('billing_usage_outbox', (table) => {
    table.increments('id').primary();
    table.string('usage_event_id', 120).notNullable().references('usage_event_id').inTable('billing_usage_events').onDelete('CASCADE');
    table.string('sink', 80).notNullable();
    table.string('status', 80).notNullable().defaultTo('pending');
    table.integer('attempts').notNullable().defaultTo(0);
    table.timestamp('next_attempt_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('exported_at');
    table.text('last_error');
    timestamps(table, knex);
    table.unique(['usage_event_id', 'sink'], {
      indexName: 'uq_usage_outbox_event_sink'
    });
    table.index(['sink', 'status', 'next_attempt_at'], 'ix_usage_outbox_due');
  });

  await knex.schema.createTable('billing_metronome_webhook_events', (table) => {
    table.increments('id').primary();
    table.string('notification_id', 240).notNullable().unique();
    table.string('event_type', 160).notNullable();
    jsonColumn(table, 'payload_json').notNullable();
    table.string('processing_status', 80).notNullable().defaultTo('processed');
    table.timestamp('received_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('processed_at');
    table.text('error_message');
  });

  await knex('billing_usage_meters').insert({
    meter_code: 'ai_credits',
    display_name: 'AI credits',
    unit_name: 'credits'
  }).onConflict('meter_code').ignore();
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('billing_metronome_webhook_events');
  await knex.schema.dropTableIfExists('billing_usage_outbox');
  await knex.schema.dropTableIfExists('billing_usage_daily_summaries');
  await knex.schema.dropTableIfExists('billing_usage_period_balances');
  await knex.schema.dropTableIfExists('billing_usage_events');
  await knex.schema.dropTableIfExists('billing_usage_reservations');
  await knex.schema.dropTableIfExists('billing_credit_grants');
  await knex.schema.dropTableIfExists('billing_usage_meters');
}
