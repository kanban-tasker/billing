import type { Knex } from 'knex';

const BUDGETS = ['source-ip', 'service', 'account', 'catalog', 'oauth', 'admin', 'stripe-notifications', 'paypal-notifications',
  'apple-notifications', 'metronome-notifications', 'google-play-notifications'];

export async function up(db: Knex): Promise<void> {
  // SQLite records this migration in its catalog without adding PostgreSQL-only DDL.
  if (db.client.config.client !== 'pg') return;

  await db.schema.createTable('runtime_shared_state', table => {
    table.integer('id').primary();
    table.string('fingerprint', 64).notNullable();
    table.string('storage', 16).notNullable();
    table.string('namespace', 80).notNullable();
    table.timestamp('configured_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
    table.check('id = 1');
    table.check("storage IN ('memory', 'redis', 'postgres')");
  });
  await db.schema.createTable('rate_limit_partitions', table => {
    table.string('namespace', 80).notNullable();
    table.string('budget', 40).notNullable();
    table.integer('occupied').notNullable();
    table.integer('maximum').notNullable();
    table.integer('window_ms').notNullable();
    table.timestamp('clock_at', { useTz: true }).notNullable();
    table.timestamp('server_started_at', { useTz: true }).notNullable();
    table.timestamp('recovery_until', { useTz: true }).notNullable();
    table.boolean('damaged').notNullable();
    table.primary(['namespace', 'budget']);
    table.check(`budget IN (${BUDGETS.map(budget => `'${budget}'`).join(', ')})`);
    table.check('maximum BETWEEN 1 AND 131072 AND occupied BETWEEN 0 AND maximum');
    table.check('window_ms BETWEEN 1 AND 60000');
  });
  await db.schema.createTable('rate_limit_counters', table => {
    table.string('namespace', 80).notNullable();
    table.string('budget', 40).notNullable();
    table.string('digest', 64).notNullable();
    table.bigInteger('hits').notNullable();
    table.timestamp('reset_at', { useTz: true }).notNullable();
    table.timestamp('clock_at', { useTz: true }).notNullable();
    table.primary(['namespace', 'budget', 'digest']);
    table.foreign(['namespace', 'budget']).references(['namespace', 'budget']).inTable('rate_limit_partitions');
    table.check("digest ~ '^[a-f0-9]{64}$'");
    table.check('hits BETWEEN 0 AND 9007199254740991');
    table.index(['namespace', 'budget', 'reset_at', 'digest'], 'ix_billing_rate_limit_expiry');
    table.index(['namespace', 'reset_at'], 'ix_billing_rate_limit_oldest');
  });
}

export async function down(db: Knex): Promise<void> {
  if (db.client.config.client !== 'pg') return;

  await db.schema.dropTableIfExists('rate_limit_counters');
  await db.schema.dropTableIfExists('rate_limit_partitions');
  await db.schema.dropTableIfExists('runtime_shared_state');
}
