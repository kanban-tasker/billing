import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex('billing_provider_events')
    .where({ processing_status: 'processed' })
    .whereNotNull('error_message')
    .update({ error_message: null });

  await knex('billing_jobs')
    .where({ status: 'completed' })
    .whereNotNull('last_error')
    .update({ last_error: null });
}

export async function down(): Promise<void> {
  // Successful rows intentionally do not retain a current error. Historical
  // attempt rows remain the reversible audit source, so there is nothing safe
  // to reconstruct here.
}
