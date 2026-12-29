import type { Knex } from 'knex';
export async function up(db: Knex): Promise<void> {
  await db.schema.alterTable('billing_provider_events', table => {
    table.string('claim_token', 64); table.string('locked_by', 160);
    table.boolean('recovery_enabled').notNullable().defaultTo(false);
    table.integer('recovery_dispatch_generation').notNullable().defaultTo(0);
    table.integer('recovery_cycle').notNullable().defaultTo(0);
    table.integer('recovery_attempts').notNullable().defaultTo(0);
    table.integer('recovery_max_attempts').notNullable().defaultTo(5);
    table.timestamp('next_attempt_at');
    table.index(['recovery_enabled', 'processing_status', 'next_attempt_at'], 'provider_event_recovery_due');
  });
  await db.schema.alterTable('billing_account_timeline_events', table => { table.string('deduplication_key', 255).nullable().unique(); });
}
export async function down(db: Knex): Promise<void> {
  await db.schema.alterTable('billing_account_timeline_events', table => { table.dropUnique(['deduplication_key']); table.dropColumn('deduplication_key'); });
  await db.schema.alterTable('billing_provider_events', table => {
    table.dropIndex(['recovery_enabled', 'processing_status', 'next_attempt_at'], 'provider_event_recovery_due');
    for (const field of ['claim_token','locked_by','recovery_enabled','recovery_dispatch_generation','recovery_cycle','recovery_attempts','recovery_max_attempts','next_attempt_at']) table.dropColumn(field);
  });
}
