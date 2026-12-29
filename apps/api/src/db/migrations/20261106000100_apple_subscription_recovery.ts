import type { Knex } from 'knex';

export async function up(db: Knex): Promise<void> {
  await db.schema.createTable('billing_apple_deliveries', t => {
    t.string('product_code', 120).notNullable();
    t.string('environment', 16).notNullable();
    t.string('transaction_id', 128).notNullable();
    t.string('store_product_id', 255).notNullable();
    t.integer('account_id').notNullable();
    t.primary(['product_code', 'environment', 'transaction_id', 'account_id']);
  });
  await db.schema.createTable('billing_apple_recovery_operations', t => {
    t.string('operation_id', 36).primary();
    t.string('product_code', 120).notNullable();
    t.string('external_account', 255).notNullable();
    t.integer('account_id').notNullable();
    t.string('environment', 16).notNullable();
    t.string('transaction_id', 128).notNullable();
    t.string('store_product_id', 255).notNullable();
  });
  await db.schema.createTable('billing_apple_recoveries', t => {
    t.increments('id').primary();
    t.string('product_code', 120).notNullable();
    t.string('environment', 16).notNullable();
    t.string('chain_id', 128).notNullable();
    t.integer('source_account').notNullable();
    t.integer('destination_account').notNullable();
    t.string('status', 16).notNullable();
    t.string('authority', 32).notNullable();
    t.string('reviewer', 255).nullable();
    t.boolean('token_update_sent').notNullable().defaultTo(false);
    t.string('cutover_transaction', 128).nullable();
    t.bigInteger('cutover_ms').nullable();
    t.timestamp('created_at').defaultTo(db.fn.now()).notNullable();
    t.timestamp('updated_at').defaultTo(db.fn.now()).notNullable();
    t.unique(['product_code', 'environment', 'chain_id', 'source_account']);
  });
}
export async function down(db: Knex): Promise<void> {
  await db.schema.dropTable('billing_apple_recoveries');
  await db.schema.dropTable('billing_apple_recovery_operations');
  await db.schema.dropTable('billing_apple_deliveries');
}
