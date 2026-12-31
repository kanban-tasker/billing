import type { Knex } from 'knex';

// Activity carries the meter code in currency for usage and credit grants.
// SQLite already stores unrestricted text. Keep money and ledger columns unchanged.
export async function up(db: Knex): Promise<void> {
  if (db.client.config.client === 'pg') {
    await db.raw('ALTER TABLE billing_activity_events ALTER COLUMN currency TYPE varchar(120)');
  }
}

export async function down(db: Knex): Promise<void> {
  if (db.client.config.client !== 'pg') return;
  const longer = await db('billing_activity_events').whereRaw('length(currency) > 12').first('id');
  if (longer) throw new Error('Cannot narrow activity units without losing recorded meter codes.');
  await db.raw('ALTER TABLE billing_activity_events ALTER COLUMN currency TYPE varchar(12)');
}
