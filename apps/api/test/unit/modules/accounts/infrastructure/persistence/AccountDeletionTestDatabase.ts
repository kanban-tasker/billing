import knex, { type Knex } from 'knex';
import { up as migrateDeletion } from '../../../../../../src/db/migrations/20260926000100_account_deletion_recovery.js';

export async function createDeletionTestDatabase(): Promise<Knex> {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });

  await db.schema.createTable('billing_accounts', (table) => {
    table.increments('id');
    table.string('product_code').notNullable();
    table.string('external_account_id').notNullable();
    table.string('external_account_type').notNullable();
    table.string('email').nullable();
    table.string('display_name').nullable();
    table.timestamp('deleted_at').nullable();
    table.timestamp('contact_deleted_at').nullable();
    table.integer('lifecycle_generation').notNullable().defaultTo(1);
    table.timestamp('updated_at').notNullable().defaultTo(db.fn.now());
    table.unique(['product_code', 'external_account_id']);
  });
  await db.schema.createTable('billing_checkout_sessions', (table) => {
    table.increments('id');
    table.integer('billing_account_id');
    table.string('status');
    table.timestamp('updated_at');
  });
  await db.schema.createTable('billing_subscriptions', (table) => {
    table.increments('id');
    table.integer('billing_account_id');
    table.string('product_code');
    table.string('provider');
    table.string('provider_environment');
    table.string('provider_subscription_id');
    table.string('status');
  });
  await db.schema.createTable('billing_provider_customers', (table) => {
    table.increments('id');
    table.integer('billing_account_id');
    table.string('provider');
    table.string('provider_customer_id');
  });
  await db.schema.createTable('billing_provider_operations', (table) => {
    table.string('operation_id').primary();
    table.integer('billing_account_id');
    table.string('product_code');
    table.string('status');
    table.string('operation_kind');
  });
  await db.schema.createTable('billing_jobs', (table) => {
    table.increments('id');
    table.string('job_id').unique();
    table.string('queue_name');
    table.string('job_type');
    table.text('payload_json');
    table.string('status');
    table.integer('attempts');
    table.integer('max_attempts');
    table.timestamp('run_after');
    table.timestamp('locked_at');
    table.string('locked_by');
    table.string('claim_token');
    table.timestamp('locked_until');
    table.timestamp('completed_at');
    table.text('last_error');
    table.timestamp('created_at');
    table.timestamp('updated_at');
  });
  await migrateDeletion(db);

  return db;
}
