import type { Knex } from 'knex';

export async function up(db: Knex): Promise<void> {
  await db.schema.alterTable('billing_usage_outbox', (table) => {
    table.string('claim_token', 64).nullable();
    table.string('locked_by', 120).nullable();
    table.timestamp('locked_until').nullable();
    table.integer('cycle_attempts').notNullable().defaultTo(0);
    table.index(['sink', 'status', 'next_attempt_at', 'locked_until'], 'ix_usage_export_claim');
  });
}

export async function down(db: Knex): Promise<void> {
  await db.schema.alterTable('billing_usage_outbox', (table) => {
    table.dropIndex([], 'ix_usage_export_claim');
    table.dropColumns('claim_token', 'locked_by', 'locked_until', 'cycle_attempts');
  });
}
