import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('billing_usage_events', (table) => {
    table.integer('cached_input_tokens');
    table.integer('cache_write_tokens');
    table.string('pricing_policy_version', 80);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('billing_usage_events', (table) => {
    table.dropColumn('pricing_policy_version');
    table.dropColumn('cache_write_tokens');
    table.dropColumn('cached_input_tokens');
  });
}
