import type { Knex } from 'knex';

export async function up(db: Knex): Promise<void> {
  for (const name of ['billing_jobs', 'billing_product_event_deliveries']) {
    await db.schema.alterTable(name, table => {
      table.string('claim_token', 64).nullable();
      table.timestamp('locked_until').nullable();
      table.index(['status', 'locked_until'], name + '_lease_expiry');
    });
  }
}

export async function down(db: Knex): Promise<void> {
  for (const name of ['billing_product_event_deliveries', 'billing_jobs']) {
    await db.schema.alterTable(name, table => {
      table.dropIndex(['status', 'locked_until'], name + '_lease_expiry');
      table.dropColumn('locked_until'); table.dropColumn('claim_token');
    });
  }
}
