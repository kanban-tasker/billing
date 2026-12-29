import type { Knex } from 'knex';

export async function up(db: Knex): Promise<void> {
  await db.schema.alterTable('billing_accounts', (table) => {
    table.integer('lifecycle_generation').notNullable().defaultTo(1);
  });
  await db.schema.createTable('billing_provider_operations', (table) => {
    table.string('operation_id', 64).primary();
    table.string('identity_hash', 64).notNullable().unique();
    table.string('product_code', 120).notNullable();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts');
    table.integer('account_generation').notNullable();
    table.string('provider', 40).notNullable();
    table.string('provider_environment', 40).notNullable();
    table.string('operation_kind', 80).notNullable();
    table.string('scope_hash', 64).notNullable();
    table.string('request_fingerprint', 128).notNullable();
    table.text('input_json').notNullable();
    table.text('result_json').nullable();
    table.string('provider_key', 64).notNullable().unique();
    table.string('status', 40).notNullable();
    table.integer('attempts').notNullable().defaultTo(0);
    table.timestamp('retry_until').notNullable();
    table.timestamp('retry_after').nullable();
    table.string('claim_token', 64).nullable();
    table.string('locked_by', 160).nullable();
    table.timestamp('locked_until').nullable();
    table.timestamp('created_at').notNullable();
    table.timestamp('updated_at').notNullable();
    table.index(['billing_account_id', 'scope_hash', 'status'], 'ix_provider_operation_scope');
  });
}

export async function down(db: Knex): Promise<void> {
  await db.schema.dropTableIfExists('billing_provider_operations');
  await db.schema.alterTable('billing_accounts', (table) => table.dropColumn('lifecycle_generation'));
}
