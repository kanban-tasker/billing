import type { Knex } from 'knex';

export async function up(db: Knex): Promise<void> {
  await db.schema.alterTable('billing_checkout_sessions', (table) => {
    table.text('creation_json').nullable();
  });
}

export async function down(db: Knex): Promise<void> {
  await db.schema.alterTable('billing_checkout_sessions', (table) => table.dropColumn('creation_json'));
}
