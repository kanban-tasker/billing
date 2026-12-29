import { expect } from 'chai';
import { EntitlementGrantDao } from '../../src/modules/entitlement-grants/infrastructure/persistence/EntitlementGrantDao.js';
import { EntitlementGrantRepositoryImpl } from '../../src/modules/entitlement-grants/infrastructure/persistence/EntitlementGrantRepositoryImpl.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

const url = process.env.INTEGRITY_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('EntitlementGrant fresh account reads PostgreSQL', function () {
  this.timeout(30_000);
  let database: Awaited<ReturnType<typeof disposableDatabase>> | undefined;
  let dao: EntitlementGrantDao;
  let repository: EntitlementGrantRepositoryImpl;
  let accountId: number;
  let foreignAccountId: number;
  let purchaseId: number;

  beforeEach(async () => {
    database = await disposableDatabase('pg', url);
    const accountRows = await database.first('billing_accounts').insert([
      { product_code: 'test', external_account_id: 'shared-external', external_account_type: 'user' },
      { product_code: 'other', external_account_id: 'shared-external', external_account_type: 'user' }
    ]).returning(['id', 'product_code']);
    accountId = Number(accountRows.find(row => row.product_code === 'test')!.id);
    foreignAccountId = Number(accountRows.find(row => row.product_code === 'other')!.id);
    const [purchase] = await database.first('billing_purchases').insert({
      billing_account_id: accountId, product_code: 'test', plan_code: 'test', provider: 'stripe',
      provider_checkout_session_id: 'synthetic-session', status: 'completed'
    }).returning('id');
    purchaseId = Number(purchase.id);
    dao = new EntitlementGrantDao(database.first);
    repository = new EntitlementGrantRepositoryImpl(dao);
  });

  afterEach(async () => {
    const ownedDatabase = database;
    database = undefined;
    await ownedDatabase?.cleanup();
  });

  const grant = (feature: string, overrides: Record<string, unknown> = {}) => ({
    billing_account_id: accountId, purchase_id: purchaseId, product_code: 'test', feature_key: feature,
    value_type: 'number', value_json: '12', status: 'active', ...overrides
  });

  it('executes exactly one joined SELECT with isolated ordered grant projection and unchanged DTOs', async () => {
    await database!.first('billing_entitlement_grants').insert([
      grant('z-feature'), grant('a-feature'), grant('revoked', { status: 'revoked' }),
      grant('foreign-product', { product_code: 'other' }),
      grant('foreign-account', { billing_account_id: foreignAccountId }),
      grant('foreign-both', { billing_account_id: foreignAccountId, product_code: 'other' })
    ]);
    const queries: string[] = [];
    const observeQuery = (query: { sql: string }) => queries.push(query.sql);
    database!.first.on('query', observeQuery);
    let result;
    try {
      result = await repository.listForExternalAccount('test', 'shared-external');
    } finally {
      database!.first.off('query', observeQuery);
    }

    expect(queries).to.have.length(1);
    expect(queries[0]).to.contain('inner join');
    expect(result.map(row => row.featureKey)).to.deep.equal(['a-feature', 'z-feature']);
    expect(result.every(row => row.planCode === 'account_grant' && row.value.type === 'number' && row.value.value === 12))
      .to.equal(true);
    expect(result.every(row => !('external_account_id' in row) && !('email' in row))).to.equal(true);
    expect((await repository.listForExternalAccount('other', 'shared-external')).map(row => row.featureKey))
      .to.deep.equal(['foreign-both']);
    expect(await repository.listForExternalAccount('test', 'missing')).to.deep.equal([]);
  });

  it('reflects committed revocation, account rename and deletion without caching or changing soft-deleted semantics', async () => {
    await database!.first('billing_entitlement_grants').insert(grant('first'));
    expect((await dao.listForExternalAccount('test', 'shared-external')).map(row => row.feature_key)).to.deep.equal(['first']);
    await database!.second('billing_entitlement_grants').where({ purchase_id: purchaseId }).update({ status: 'revoked' });
    expect(await dao.listForExternalAccount('test', 'shared-external')).to.deep.equal([]);
    await database!.second('billing_entitlement_grants').insert(grant('second'));
    await database!.second('billing_accounts').where({ id: accountId }).update({ deleted_at: new Date() });
    expect(await dao.listForExternalAccount('test', 'shared-external')).to.deep.equal(await dao.listForAccount('test', accountId));
    await database!.second('billing_accounts').where({ id: accountId }).update({ external_account_id: 'renamed' });
    expect(await dao.listForExternalAccount('test', 'shared-external')).to.deep.equal([]);
    expect((await dao.listForExternalAccount('test', 'renamed')).map(row => row.feature_key)).to.deep.equal(['second']);
    await database!.second('billing_accounts').where({ id: accountId }).delete();
    expect(await dao.listForExternalAccount('test', 'renamed')).to.deep.equal([]);
  });

  it('propagates storage failure rather than returning a prior successful result', async () => {
    await database!.first('billing_entitlement_grants').insert(grant('first'));
    await repository.listForExternalAccount('test', 'shared-external');
    await database!.second.schema.dropTable('billing_entitlement_grants');

    const [result] = await Promise.allSettled([repository.listForExternalAccount('test', 'shared-external')]);

    expect(result?.status).to.equal('rejected');
  });
});
