import type { Knex } from 'knex';
export async function up(db: Knex): Promise<void> {
  await db.schema.createTable('billing_apple_period_financial_events',t=>{
    t.string('product_code',120).notNullable(); t.string('environment',16).notNullable();
    t.string('chain_id',128).notNullable(); t.string('transaction_id',128).notNullable();
    t.string('state',16).notNullable(); t.bigInteger('signed_at_ms').nullable();
    t.string('event_id',128).nullable(); t.timestamp('updated_at').notNullable().defaultTo(db.fn.now());
    t.primary(['product_code','environment','transaction_id']);
  });
}
export async function down(db: Knex): Promise<void> { await db.schema.dropTable('billing_apple_period_financial_events'); }
