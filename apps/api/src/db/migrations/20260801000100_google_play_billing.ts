import type { Knex } from 'knex';
import { jsonColumn, stringifyJson } from '../knex.js';

function timestamps(table: Knex.CreateTableBuilder, knex: Knex): void {
  table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
}

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('billing_google_play_account_links', (table) => {
    table.increments('id').primary();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
    table.string('product_code', 120).notNullable();
    table.string('package_name', 240).notNullable();
    table.string('obfuscated_account_id', 64).notNullable();
    timestamps(table, knex);
    table.unique(['billing_account_id', 'package_name'], { indexName: 'uq_google_play_account_package' });
    table.unique(['package_name', 'obfuscated_account_id'], { indexName: 'uq_google_play_obfuscated_account' });
  });

  await knex.schema.createTable('billing_google_play_purchase_tokens', (table) => {
    table.increments('id').primary();
    table.string('purchase_token_hash', 64).notNullable().unique();
    table.text('purchase_token_ciphertext').notNullable();
    table.string('purchase_token_iv', 64).notNullable();
    table.string('purchase_token_auth_tag', 64).notNullable();
    table.integer('encryption_key_version').notNullable();
    table.integer('billing_account_id').references('id').inTable('billing_accounts').onDelete('SET NULL');
    table.string('product_code', 120);
    table.string('package_name', 240).notNullable();
    table.string('product_id', 240);
    table.string('product_type', 40);
    table.string('base_plan_id', 240);
    table.string('linked_purchase_token_hash', 64);
    table.string('latest_order_id_hash', 64);
    table.string('purchase_state', 80).notNullable().defaultTo('unknown');
    table.string('raw_provider_status', 120);
    table.string('fulfillment_status', 40).notNullable().defaultTo('pending');
    table.string('fulfillment_error_code', 120);
    table.string('acknowledgement_state', 40).notNullable().defaultTo('not_required');
    table.string('consumption_state', 40).notNullable().defaultTo('not_required');
    table.string('finalization_status', 40).notNullable().defaultTo('not_required');
    table.integer('finalization_attempts').notNullable().defaultTo(0);
    table.string('finalization_error_code', 120);
    table.timestamp('purchase_time');
    table.timestamp('expiry_time');
    table.boolean('cancel_at_period_end').notNullable().defaultTo(false);
    table.timestamp('last_verified_at');
    table.timestamp('voided_at');
    table.string('operation_lock_id', 120);
    table.timestamp('operation_locked_until');
    jsonColumn(table, 'metadata_json').notNullable().defaultTo(stringifyJson({}));
    timestamps(table, knex);
    table.index(['billing_account_id', 'product_code', 'purchase_state'], 'ix_google_play_tokens_account_state');
    table.index(['finalization_status', 'updated_at'], 'ix_google_play_tokens_finalization');
    table.index(['fulfillment_status', 'updated_at'], 'ix_google_play_tokens_fulfillment');
    table.index(['last_verified_at'], 'ix_google_play_tokens_last_verified');
    table.index(['linked_purchase_token_hash'], 'ix_google_play_tokens_linked');
    table.index(['operation_locked_until'], 'ix_google_play_tokens_operation_lock');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('billing_google_play_purchase_tokens');
  await knex.schema.dropTableIfExists('billing_google_play_account_links');
}
