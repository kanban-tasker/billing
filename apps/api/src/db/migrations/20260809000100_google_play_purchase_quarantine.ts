import type { Knex } from 'knex';

const TABLE = 'billing_google_play_purchase_tokens';
const INDEX = 'ix_google_play_tokens_reconciliation_due';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable(TABLE, (table) => {
    table.string('reconciliation_status', 24).notNullable().defaultTo('eligible');
    table.integer('reconciliation_attempts').notNullable().defaultTo(0);
    table.timestamp('next_reconciliation_at').nullable();
    table.string('reconciliation_error_code', 120).nullable();
    table.timestamp('quarantined_at').nullable();
    table.index(['reconciliation_status', 'next_reconciliation_at', 'last_verified_at'], INDEX);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable(TABLE, (table) => {
    table.dropIndex(['reconciliation_status', 'next_reconciliation_at', 'last_verified_at'], INDEX);
    table.dropColumn('quarantined_at');
    table.dropColumn('reconciliation_error_code');
    table.dropColumn('next_reconciliation_at');
    table.dropColumn('reconciliation_attempts');
    table.dropColumn('reconciliation_status');
  });
}
