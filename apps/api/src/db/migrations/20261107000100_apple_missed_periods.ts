import type { Knex } from 'knex';

export async function up(db: Knex): Promise<void> {
  await db.schema.alterTable('billing_apple_recovery_operations', t => t.string('settlement_state',16).nullable());
  await db.schema.createTable('billing_apple_missed_periods', t => {
    t.string('product_code',120).notNullable();
    t.string('environment',16).notNullable();
    t.string('chain_id',128).notNullable();
    t.string('transaction_id',128).notNullable();
    t.integer('account_id').nullable();
    t.integer('test_consumption_id').nullable();
    t.integer('access_grant_id').nullable();
    t.string('status',16).notNullable();
    t.timestamp('created_at').notNullable().defaultTo(db.fn.now());
    t.primary(['product_code','environment','transaction_id']);
  });
}

export async function down(db: Knex): Promise<void> {
  await db.schema.alterTable('billing_apple_recovery_operations', t => t.dropColumn('settlement_state'));
  await db.schema.dropTable('billing_apple_missed_periods');
}
