import type { Knex } from 'knex';

export async function up(db: Knex): Promise<void> {
  await db.schema.createTable('billing_schedules', table => {
    table.string('schedule_key', 255).primary();
    table.string('configuration_hash', 64).notNullable();
    table.boolean('enabled').notNullable();
    table.bigInteger('interval_ms').notNullable();
    table.timestamp('next_due_at').notNullable();
    table.string('last_job_id', 255).nullable();
    table.timestamp('updated_at').notNullable();
    table.index(['enabled', 'next_due_at']);
  });
}

export async function down(db: Knex): Promise<void> {
  await db.schema.dropTable('billing_schedules');
}
