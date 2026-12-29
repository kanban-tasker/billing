import type { Knex } from 'knex';
import { jsonColumn } from '../knex.js';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('billing_product_events', (table) => {
    table.increments('id').primary();
    table.string('event_id', 80).notNullable().unique();
    table.integer('schema_version').notNullable().defaultTo(1);
    table.string('product_code', 120).notNullable();
    table.integer('billing_account_id').nullable().references('id').inTable('billing_accounts').onDelete('SET NULL');
    table.string('external_account_id', 256).notNullable();
    table.string('event_type', 120).notNullable();
    table.string('idempotency_key', 300).notNullable().unique();
    table.timestamp('occurred_at').notNullable();
    table.string('source_provider', 80).notNullable();
    table.string('source_resource_type', 120).notNullable();
    table.string('source_resource_id', 300).notNullable();
    jsonColumn(table, 'payload_json').notNullable();
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
    table.index(['product_code', 'external_account_id']);
    table.index(['event_type']);
  });

  await knex.schema.createTable('billing_product_event_deliveries', (table) => {
    table.increments('id').primary();
    table.integer('product_event_id').notNullable().references('id').inTable('billing_product_events').onDelete('CASCADE');
    table.string('subscriber_key', 120).notNullable();
    table.string('subscriber_url', 1000).notNullable();
    table.string('auth_mode', 40).notNullable();
    table.string('status', 40).notNullable().defaultTo('queued');
    table.integer('attempts').notNullable().defaultTo(0);
    table.integer('max_attempts').notNullable().defaultTo(8);
    table.timestamp('next_attempt_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('locked_at').nullable();
    table.string('locked_by', 120).nullable();
    table.timestamp('delivered_at').nullable();
    table.text('last_error').nullable();
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
    table.unique(['product_event_id', 'subscriber_key']);
    table.index(['status', 'next_attempt_at']);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('billing_product_event_deliveries');
  await knex.schema.dropTableIfExists('billing_product_events');
}
