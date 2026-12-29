import type { ProductEventDelivery } from '../../../../../../src/modules/product-events/domain/ProductEventTypes.js';
import { expect } from 'chai';
import knex from 'knex';
import type { Knex } from 'knex';
import { ProductEventDao } from '../../../../../../src/modules/product-events/infrastructure/persistence/ProductEventDao.js';

describe('ProductEventDao', () => {
  let db: Knex;

  beforeEach(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('billing_product_event_deliveries', (table) => {
      table.increments('id').primary();
      table.string('status').notNullable();
      table.timestamp('delivered_at');
      table.timestamp('locked_at');
      table.string('locked_by');
      table.string('claim_token'); table.timestamp('locked_until');
      table.text('last_error');
      table.timestamp('updated_at').notNullable();
    });
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('clears stale delivery errors after a successful retry', async () => {
    const [id] = await db('billing_product_event_deliveries').insert({
      status: 'processing',
      locked_at: new Date(),
      locked_by: 'worker-1', claim_token: 'claim-1', locked_until: new Date(Date.now() + 120_000),
      last_error: 'temporary subscriber rejection',
      updated_at: new Date()
    });

    await new ProductEventDao(db).markDelivered({ id: Number(id), claim: { token: 'claim-1', owner: 'worker-1', expiresAt: new Date() } } as ProductEventDelivery);

    const delivered = await db('billing_product_event_deliveries').where({ id }).first();
    expect(delivered?.status).to.equal('delivered');
    expect(delivered?.last_error).to.equal(null);
    expect(delivered?.locked_at).to.equal(null);
    expect(delivered?.locked_by).to.equal(null);
    expect(delivered?.delivered_at).to.not.equal(null);
  });
});
