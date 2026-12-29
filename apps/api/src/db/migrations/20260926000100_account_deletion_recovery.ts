import type { Knex } from 'knex';

export async function up(db: Knex): Promise<void> {
  await db.schema.alterTable('billing_accounts', (table) => {
    table.timestamp('deletion_requested_at').nullable();
    table.string('deletion_operation_id', 64).nullable();
  });

  await db.schema.createTable('billing_account_deletions', (table) => {
    table.string('operation_id', 64).primary();
    table.string('product_code', 120).notNullable();
    table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts');
    table.integer('account_generation').notNullable();
    table.string('request_fingerprint', 64).notNullable();

    table.integer('workflow_version').notNullable().defaultTo(1);
    table.string('stage', 48).notNullable().defaultTo('snapshot_subscriptions');
    table.string('status', 48).notNullable().defaultTo('pending');
    table.integer('snapshot_cursor').notNullable().defaultTo(0);
    table.boolean('snapshot_complete').notNullable().defaultTo(false);
    table.integer('attempts').notNullable().defaultTo(0);
    table.timestamp('retry_after').notNullable();

    table.string('claim_token', 64).nullable();
    table.string('locked_by', 160).nullable();
    table.timestamp('locked_until').nullable();

    table.string('failure_code', 120).nullable();
    table.text('result_json').nullable();
    table.timestamp('created_at').notNullable();
    table.timestamp('updated_at').notNullable();
    table.timestamp('completed_at').nullable();

    table.unique(['billing_account_id', 'account_generation'], { indexName: 'uq_account_deletion_generation' });
    table.index(['status', 'retry_after', 'operation_id'], 'ix_account_deletion_recovery');
  });

  await db.schema.createTable('billing_account_deletion_steps', (table) => {
    table.increments('id').primary();
    table.string('deletion_operation_id', 64).notNullable()
      .references('operation_id').inTable('billing_account_deletions');
    table.string('kind', 48).notNullable();
    table.integer('resource_id').notNullable();
    table.string('provider', 40).notNullable();
    table.string('provider_environment', 40).notNullable();
    table.text('request_json').notNullable();

    table.string('status', 40).notNullable().defaultTo('pending');
    table.string('provider_operation_id', 64).nullable();
    table.string('warning_code', 120).nullable();
    table.text('result_json').nullable();
    table.timestamp('created_at').notNullable();
    table.timestamp('updated_at').notNullable();

    table.unique(['deletion_operation_id', 'kind', 'resource_id'], { indexName: 'uq_account_deletion_step' });
    table.index(['deletion_operation_id', 'status', 'id'], 'ix_account_deletion_step_pending');
  });
}

export async function down(db: Knex): Promise<void> {
  await db.schema.dropTableIfExists('billing_account_deletion_steps');
  await db.schema.dropTableIfExists('billing_account_deletions');

  await db.schema.alterTable('billing_accounts', (table) => {
    table.dropColumn('deletion_operation_id');
    table.dropColumn('deletion_requested_at');
  });
}
