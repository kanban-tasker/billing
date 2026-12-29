import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import { EntitlementGrantDao } from '../../../../../../src/modules/entitlement-grants/infrastructure/persistence/EntitlementGrantDao.js';

describe('EntitlementGrantDao', () => {
  let db: Knex;
  let dao: EntitlementGrantDao;

  beforeEach(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('billing_accounts', table => {
      table.increments('id').primary();
      table.string('product_code').notNullable();
      table.string('external_account_id').notNullable();
      table.string('email');
      table.timestamp('deleted_at');
      table.unique(['product_code', 'external_account_id']);
    });
    await db.schema.createTable('billing_entitlement_grants', table => {
      table.increments('id').primary();
      table.integer('billing_account_id').notNullable();
      table.string('product_code').notNullable();
      table.string('feature_key').notNullable();
      table.string('value_type').notNullable();
      table.text('value_json').notNullable();
      table.string('status').notNullable();
      table.timestamp('created_at').notNullable().defaultTo(db.fn.now());
      table.timestamp('updated_at').notNullable().defaultTo(db.fn.now());
    });
    await db('billing_accounts').insert([
      { id: 10, product_code: 'example_notes', external_account_id: 'shared-external', email: 'private-account-value' },
      { id: 20, product_code: 'other_product', external_account_id: 'shared-external' },
      { id: 30, product_code: 'example_notes', external_account_id: 'other-account' }
    ]);
    dao = new EntitlementGrantDao(db);
  });

  afterEach(async () => db.destroy());

  describe('listForExternalAccount', () => {
    const grant = (feature: string, overrides: Record<string, unknown> = {}) => ({
      billing_account_id: 10, product_code: 'example_notes', feature_key: feature,
      value_type: 'number', value_json: '10', status: 'active', ...overrides
    });

    it('uses one SQL statement and projects only ordered active grant rows', async () => {
      await db('billing_entitlement_grants').insert([
        grant('z-feature', { id: 91 }), grant('a-feature', { id: 92 }),
        grant('revoked', { status: 'revoked' }), grant('review', { status: 'manual_review' })
      ]);
      const queries: Knex.Sql[] = [];
      db.on('query', query => queries.push(query));

      const rows = await dao.listForExternalAccount('example_notes', 'shared-external');

      expect(queries).to.have.length(1);
      expect(queries[0]!.sql).to.contain('inner join');
      expect(rows.map(row => row.feature_key)).to.deep.equal(['a-feature', 'z-feature']);
      expect(rows.map(row => row.id)).to.deep.equal([92, 91]);
      expect(rows.every(row => !('email' in row) && !('external_account_id' in row))).to.equal(true);
    });

    it('requires both product bindings and the exact external account', async () => {
      await db('billing_entitlement_grants').insert([
        grant('owned'), grant('foreign-account', { billing_account_id: 30 }),
        grant('foreign-product', { billing_account_id: 20, product_code: 'other_product' }),
        grant('mismatched-account-product', { billing_account_id: 20 }),
        grant('mismatched-grant-product', { product_code: 'other_product' })
      ]);

      const rows = await dao.listForExternalAccount('example_notes', 'shared-external');

      expect(rows.map(row => row.feature_key)).to.deep.equal(['owned']);
      expect((await dao.listForExternalAccount('other_product', 'shared-external')).map(row => row.feature_key))
        .to.deep.equal(['foreign-product']);
      expect(await dao.listForExternalAccount('example_notes', 'missing')).to.deep.equal([]);
      expect(await dao.listForExternalAccount('missing', 'shared-external')).to.deep.equal([]);
    });

    it('preserves the existing numeric-account read semantics for a soft-deleted account', async () => {
      await db('billing_accounts').where({ id: 10 }).update({ deleted_at: new Date() });
      await db('billing_entitlement_grants').insert([grant('active'), grant('revoked', { status: 'revoked' })]);
      const expected = await dao.listForAccount('example_notes', 10);

      expect(await dao.listForExternalAccount('example_notes', 'shared-external')).to.deep.equal(expected);
    });

    it('reads new grants, revocations and changed account ownership freshly on every call', async () => {
      await db('billing_entitlement_grants').insert(grant('first'));
      expect((await dao.listForExternalAccount('example_notes', 'shared-external')).map(row => row.feature_key))
        .to.deep.equal(['first']);
      await db('billing_entitlement_grants').where({ feature_key: 'first' }).update({ status: 'revoked' });
      await db('billing_entitlement_grants').insert(grant('second'));
      expect((await dao.listForExternalAccount('example_notes', 'shared-external')).map(row => row.feature_key))
        .to.deep.equal(['second']);
      await db('billing_accounts').where({ id: 10 }).update({ external_account_id: 'renamed' });
      expect(await dao.listForExternalAccount('example_notes', 'shared-external')).to.deep.equal([]);
      await db('billing_accounts').insert({ id: 40, product_code: 'example_notes', external_account_id: 'shared-external' });
      await db('billing_entitlement_grants').insert(grant('replacement', { billing_account_id: 40 }));
      expect((await dao.listForExternalAccount('example_notes', 'shared-external')).map(row => row.feature_key))
        .to.deep.equal(['replacement']);
    });

    it('propagates SQL failure instead of returning empty or previously read grants', async () => {
      await db('billing_entitlement_grants').insert(grant('first'));
      await dao.listForExternalAccount('example_notes', 'shared-external');
      await db.schema.dropTable('billing_entitlement_grants');

      const [result] = await Promise.allSettled([dao.listForExternalAccount('example_notes', 'shared-external')]);

      expect(result?.status).to.equal('rejected');
    });
  });
});
