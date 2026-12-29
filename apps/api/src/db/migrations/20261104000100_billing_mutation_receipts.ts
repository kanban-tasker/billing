import type { Knex } from 'knex';

export async function up(db: Knex): Promise<void> {
  await db.schema.createTable('billing_mutation_receipts', table => {
    table.string('product_code', 120).notNullable();
    table.string('account_id', 255).notNullable();
    table.string('operation_id', 36).notNullable();
    table.string('kind', 32).notNullable();
    table.string('fingerprint', 64).notNullable();
    table.string('state', 24).notNullable();
    table.string('failure_code', 100).nullable();
    table.timestamp('created_at').notNullable();
    table.timestamp('updated_at').notNullable();
    table.primary(['product_code', 'account_id', 'operation_id']);
  });
}
export async function down(db: Knex): Promise<void> {
  await db.schema.dropTable('billing_mutation_receipts');
}
