import type { Knex } from 'knex';
import { jsonColumn, stringifyJson } from '../knex.js';

async function addColumnIfMissing(
  knex: Knex,
  tableName: string,
  columnName: string,
  addColumn: (table: Knex.AlterTableBuilder) => void
): Promise<void> {
  const tableExists = await knex.schema.hasTable(tableName);
  if (!tableExists) return;

  const columnExists = await knex.schema.hasColumn(tableName, columnName);
  if (columnExists) return;

  await knex.schema.alterTable(tableName, addColumn);
}

async function dropColumnIfPresent(knex: Knex, tableName: string, columnName: string): Promise<void> {
  const tableExists = await knex.schema.hasTable(tableName);
  if (!tableExists) return;

  const columnExists = await knex.schema.hasColumn(tableName, columnName);
  if (!columnExists) return;

  await knex.schema.alterTable(tableName, (table) => {
    table.dropColumn(columnName);
  });
}

export async function up(knex: Knex): Promise<void> {
  await addColumnIfMissing(knex, 'billing_plans', 'purchase_entitlement_policy', (table) => {
    table.string('purchase_entitlement_policy', 80).notNullable().defaultTo('manual_review');
  });

  await addColumnIfMissing(knex, 'billing_plans', 'dispute_entitlement_policy', (table) => {
    table.string('dispute_entitlement_policy', 80).notNullable().defaultTo('manual_review');
  });

  await addColumnIfMissing(knex, 'billing_provider_events', 'attempt_count', (table) => {
    table.integer('attempt_count').notNullable().defaultTo(0);
  });

  await addColumnIfMissing(knex, 'billing_provider_events', 'processing_started_at', (table) => {
    table.timestamp('processing_started_at');
  });

  await addColumnIfMissing(knex, 'billing_provider_events', 'last_attempt_at', (table) => {
    table.timestamp('last_attempt_at');
  });

  await addColumnIfMissing(knex, 'billing_provider_events', 'locked_until', (table) => {
    table.timestamp('locked_until');
  });

  const attemptTableExists = await knex.schema.hasTable('billing_provider_event_attempts');
  if (!attemptTableExists) {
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
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('billing_provider_event_attempts');

  await dropColumnIfPresent(knex, 'billing_provider_events', 'locked_until');
  await dropColumnIfPresent(knex, 'billing_provider_events', 'last_attempt_at');
  await dropColumnIfPresent(knex, 'billing_provider_events', 'processing_started_at');
  await dropColumnIfPresent(knex, 'billing_provider_events', 'attempt_count');

  await dropColumnIfPresent(knex, 'billing_plans', 'dispute_entitlement_policy');
  await dropColumnIfPresent(knex, 'billing_plans', 'purchase_entitlement_policy');
}
