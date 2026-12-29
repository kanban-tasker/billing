import type { Knex } from 'knex';
export async function up(db: Knex): Promise<void> {
  await db.schema.alterTable('billing_apple_recovery_operations', t => {
    t.dropPrimary();
    t.primary(['product_code','external_account','operation_id']);
  });
}
export async function down(db: Knex): Promise<void> {
  await db.schema.alterTable('billing_apple_recovery_operations', t => {
    t.dropPrimary();
    t.primary(['operation_id']);
  });
}
