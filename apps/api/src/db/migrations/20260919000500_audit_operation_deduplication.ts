import type { Knex } from 'knex';

export async function up(db: Knex): Promise<void> {
  await db.schema.alterTable('billing_admin_audit_logs', (table) => {
    table.string('deduplication_key', 180).nullable().unique();
  });
}

export async function down(db: Knex): Promise<void> {
  await db.schema.alterTable('billing_admin_audit_logs', (table) => table.dropColumn('deduplication_key'));
}
