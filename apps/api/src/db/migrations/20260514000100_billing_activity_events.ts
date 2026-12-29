import type { Knex } from 'knex';
import { jsonColumn, stringifyJson } from '../knex.js';

function timestamps(table: Knex.CreateTableBuilder, knex: Knex): void {
  table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
}

export async function up(knex: Knex): Promise<void> {
  const exists = await knex.schema.hasTable('billing_activity_events');
  if (exists) return;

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
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('billing_activity_events');
}
