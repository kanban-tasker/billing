import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import { BillingActivityDao } from '../../../../../../src/modules/billing-activity/infrastructure/persistence/BillingActivityDao.js';
import { BillingActivityRepositoryImpl } from '../../../../../../src/modules/billing-activity/infrastructure/persistence/BillingActivityRepositoryImpl.js';
import { up as createActivityTable } from '../../../../../../src/db/migrations/20260514000100_billing_activity_events.js';

describe('BillingActivityDao', () => {
  let db: Knex;
  let dao: BillingActivityDao;
  let repository: BillingActivityRepositoryImpl;

  beforeEach(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.raw('PRAGMA foreign_keys = ON');
    await db.schema.createTable('billing_accounts', table => {
      table.increments('id').primary();
      table.string('product_code').notNullable();
      table.string('external_account_id').notNullable();
      table.timestamp('deleted_at');
    });
    await createActivityTable(db);
    await db('billing_accounts').insert([
      { id: 305, product_code: 'example_notes', external_account_id: '61' },
      { id: 306, product_code: 'another_product', external_account_id: 'foreign-account' },
      { id: 307, product_code: 'example_notes', external_account_id: 'deleted-account', deleted_at: '2026-11-01' }
    ]);
    dao = new BillingActivityDao(db);
    repository = new BillingActivityRepositoryImpl(dao);
  });

  afterEach(async () => { await db.destroy(); });

  describe('list', () => {
    for (const provider of ['apple', 'google_play', 'stripe', 'paypal'] as const) {
      it(`resolves a known ${provider} account for display, filtering and search without rewriting activity`, async () => {
        await dao.record({ dedupeKey: provider, productCode: 'example_notes', billingAccountId: 305,
          provider, activityType: 'subscription', eventType: 'subscription.active', title: 'Subscription active' });

        const all = await repository.list({ provider });
        expect(all).to.have.length(1);
        expect(all[0]).to.include({ externalAccountId: '61', billingAccountId: 305, provider });
        expect(await repository.list({ provider, externalAccountId: '61' })).to.have.length(1);
        expect(await repository.list({ provider, search: '61' })).to.have.length(1);
        expect(await repository.list({ provider, externalAccountId: 'different' })).to.have.length(0);
        expect((await db('billing_activity_events').first()).external_account_id).to.equal(null);
      });
    }

    it('retains a recorded external identity instead of replacing historical evidence', async () => {
      await dao.record({ dedupeKey: 'recorded', productCode: 'example_notes', billingAccountId: 305,
        externalAccountId: 'recorded-account', activityType: 'payment', eventType: 'payment.complete', title: 'Paid' });
      expect((await repository.list({}))[0]!.externalAccountId).to.equal('recorded-account');
      expect(await repository.list({ externalAccountId: '61' })).to.have.length(0);
      expect(await repository.list({ externalAccountId: 'recorded-account' })).to.have.length(1);
    });

    it('does not infer identities from missing, deleted, cross-product or unscoped references', async () => {
      for (const [key, product, account] of [
        ['provider-event', null, null], ['other-product', 'example_notes', 306],
        ['deleted', 'example_notes', 307], ['unscoped', null, 305]
      ] as const) {
        await dao.record({ dedupeKey: key, productCode: product, billingAccountId: account,
          activityType: 'webhook', eventType: 'provider.processed', title: key,
          metadata: { accountId: 'foreign-account', billingAccountId: 305 } });
      }
      const results = await repository.list({});
      expect(results).to.have.length(4);
      expect(results.every(row => row.externalAccountId === null)).to.equal(true);
      expect(await repository.list({ externalAccountId: 'foreign-account' })).to.have.length(0);
      expect(await repository.list({ search: 'foreign-account' })).to.have.length(0);
      expect(await repository.list({ search: 'deleted-account' })).to.have.length(0);
    });

    it('preserves explicit historical identity when the Billing reference was removed', async () => {
      await dao.record({ dedupeKey: 'removed', productCode: 'example_notes', billingAccountId: 305,
        externalAccountId: '61', activityType: 'payment', eventType: 'paid', title: 'Historical payment' });
      await db('billing_accounts').where({ id: 305 }).delete();
      expect((await repository.list({ externalAccountId: '61' }))[0]).to.include({ externalAccountId: '61', billingAccountId: null });
    });

    it('retains product, provider, status, activity, account, plan, limit and ordering filters with the join', async () => {
      for (const [key, provider, status, time] of [
        ['older', 'apple', 'processed', '2026-11-01T00:00:00Z'],
        ['newer', 'apple', 'processed', '2026-11-02T00:00:00Z'],
        ['failed', 'apple', 'failed', '2026-11-03T00:00:00Z'],
        ['other-provider', 'stripe', 'processed', '2026-11-04T00:00:00Z']
      ] as const) {
        await dao.record({ dedupeKey: key, productCode: 'example_notes', billingAccountId: 305,
          provider, status, planCode: 'personal_monthly', activityType: 'subscription',
          eventType: 'active', title: key, occurredAt: new Date(time) });
      }
      const results = await repository.list({ productCode: 'example_notes', provider: 'apple', status: 'processed',
        planCode: 'personal_monthly', activityType: 'subscription', billingAccountId: 305, externalAccountId: '61', limit: 1 });
      expect(results.map(row => row.title)).to.deep.equal(['newer']);
      expect(await repository.list({ productCode: 'another_product', externalAccountId: '61' })).to.have.length(0);
    });

    it('performs only reads, retaining account, activity and financial records on repeated requests', async () => {
      await db.schema.createTable('billing_subscriptions', table => { table.integer('id'); table.integer('billing_account_id'); table.string('status'); });
      await db.schema.createTable('billing_credit_grants', table => { table.integer('id'); table.integer('billing_account_id'); table.integer('original_amount'); });
      await db('billing_subscriptions').insert({ id: 29, billing_account_id: 305, status: 'active' });
      await db('billing_credit_grants').insert({ id: 168, billing_account_id: 305, original_amount: 250 });
      await dao.record({ dedupeKey: 'read-only', productCode: 'example_notes', billingAccountId: 305,
        activityType: 'subscription', eventType: 'active', title: 'Active' });
      const tables = ['billing_accounts', 'billing_activity_events', 'billing_subscriptions', 'billing_credit_grants'];
      const before = await Promise.all(tables.map(table => db(table).select('*').orderBy('id')));
      const statements: string[] = [];
      db.on('query', query => { statements.push(String(query.sql)); });
      await repository.list({});
      await repository.list({ externalAccountId: '61' });
      await repository.list({ search: '61' });
      expect(statements.length).to.equal(3);
      expect(statements.every(sql => /^select\b/i.test(sql))).to.equal(true);
      const after = await Promise.all(tables.map(table => db(table).select('*').orderBy('id')));
      expect(after).to.deep.equal(before);
    });
  });
});
