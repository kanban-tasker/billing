import { expect } from 'chai';
import knex from 'knex';
import type { Knex } from 'knex';
import { CheckoutSessionDao } from '../../../../../../src/modules/checkout/infrastructure/persistence/CheckoutSessionDao.js';

describe('CheckoutSessionDao', () => {
  let db: Knex;
  let dao: CheckoutSessionDao;

  beforeEach(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('billing_checkout_sessions', (table) => {
      table.increments('id').primary();
      table.string('status').notNullable();
      table.timestamp('expired_at').nullable();
      table.timestamp('last_checked_at').nullable();
      table.timestamp('updated_at').nullable();
    });
    await db.schema.alterTable('billing_checkout_sessions', table => { table.integer('billing_account_id'); table.string('product_code'); table.string('provider'); table.string('provider_session_id'); });
    await db.schema.createTable('billing_accounts', table => { table.increments('id'); table.string('product_code'); table.string('external_account_id'); table.timestamp('deleted_at'); });
    dao = new CheckoutSessionDao(db);
  });

  afterEach(async () => db.destroy());

  it('resolves only the persisted product owner for checkout throttling', async () => {
    const [account] = await db('billing_accounts').insert({ product_code: 'A', external_account_id: 'owner' });
    await db('billing_checkout_sessions').insert({ status: 'created', billing_account_id: account, product_code: 'A', provider: 'stripe', provider_session_id: 'session' });
    expect(await dao.checkoutAccount('A', 'stripe', 'session')).to.equal('owner');
    for (const [product, provider] of [['B', 'stripe'], ['A', 'paypal']]) {
      try { await dao.checkoutAccount(product!, provider!, 'session'); expect.fail('Expected rejected ownership'); }
      catch (error) { expect((error as Error).message).to.equal('Checkout session not found.'); }
    }
    await db('billing_accounts').where({ id: account }).update({ deleted_at: new Date() });
    try { await dao.checkoutAccount('A', 'stripe', 'session'); expect.fail('Expected deleted account rejection'); }
    catch (error) { expect((error as Error).message).to.equal('Checkout session not found.'); }
  });
  it('expires only mutable sessions and never regresses completed sessions', async () => {
    const [createdId] = await db('billing_checkout_sessions').insert({ status: 'created' });
    const [completedId] = await db('billing_checkout_sessions').insert({ status: 'completed' });

    const expired = await dao.markExpired(Number(createdId));
    const completed = await dao.markExpired(Number(completedId));

    expect(expired.status).to.equal('expired');
    expect(expired.expired_at).not.to.equal(null);
    expect(completed.status).to.equal('completed');
    expect(completed.expired_at).to.equal(null);
  });
});
