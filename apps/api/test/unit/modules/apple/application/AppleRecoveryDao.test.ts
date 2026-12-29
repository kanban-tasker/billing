import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import { up } from '../../../../../src/db/migrations/20261106000100_apple_subscription_recovery.js';
import { up as missedPeriods } from '../../../../../src/db/migrations/20261107000100_apple_missed_periods.js';
import { up as financialEvents } from '../../../../../src/db/migrations/20261107000300_apple_period_financial_events.js';
import { AppleRecoveryDao } from '../../../../../src/modules/apple/infrastructure/persistence/AppleRecoveryDao.js';

describe('durable Apple recovery claims', () => {
  let db: Knex;
  const claim = { productCode: 'app', environment: 'sandbox' as const, chainId: 'chain', source: 1, destination: 2 };
  beforeEach(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await up(db);
    await missedPeriods(db);
    await financialEvents(db);
    await db.schema.createTable('billing_accounts', t => { t.integer('id'); t.string('product_code'); t.timestamp('deleted_at'); t.timestamp('deletion_requested_at'); });
    await db.schema.createTable('billing_subscriptions', t => {
      t.string('product_code'); t.string('provider'); t.string('provider_environment'); t.string('provider_subscription_id');
      t.integer('billing_account_id'); t.string('status'); t.timestamp('current_period_start'); t.timestamp('current_period_end'); t.timestamp('updated_at');
    });
    await db('billing_accounts').insert([1,2,3].map(id => ({ id, product_code: 'app', deleted_at: id === 1 ? new Date(10) : null })));
    await db('billing_subscriptions').insert({ product_code: 'app', provider: 'apple', provider_environment: 'sandbox', provider_subscription_id: 'chain', billing_account_id: 1, status: 'canceled' });
  });
  afterEach(async () => { await db.destroy(); });
  it('requires both an exact historical activation and the corresponding period grant', async () => {
    await db.schema.createTable('billing_product_events', t => {
      for (const field of ['product_code','event_type','source_provider','source_resource_type','source_resource_id','payload_json']) t.string(field);
      t.integer('billing_account_id');
    });
    await db.schema.createTable('billing_credit_grants', t => {
      t.increments('id'); t.integer('billing_account_id'); t.integer('original_amount');
      for (const field of ['product_code','grant_type','source_provider','source_type','source_id','status','metadata_json']) t.string(field);
    });
    const repo = new AppleRecoveryDao(db);
    const time = Date.now();
    const period = new Date(time).toISOString();
    await db('billing_product_events').insert({ product_code: 'app', billing_account_id: 2, event_type: 'subscription.activated',
      source_provider: 'apple', source_resource_type: 'transaction', source_resource_id: 'sandbox:paid',
      payload_json: JSON.stringify({ activationTransactionId: 'paid', subscriptionId: 'chain', planCode: 'personal', status: 'active', currentPeriodStart: period }) });
    expect(await repo.historicallyDelivered(claim, 2, 'paid', time, 'personal')).equal(false);
    await db('billing_credit_grants').insert({ product_code: 'app', billing_account_id: 2, grant_type: 'monthly_subscription',
      source_provider: 'apple', source_type: 'subscription', source_id: 'apple:sandbox:chain:' + period, original_amount: 250 });
    expect(await repo.historicallyDelivered(claim, 2, 'paid', time, 'personal')).equal(true);
    expect(await repo.historicallyDelivered(claim, 1, 'paid', time, 'personal')).equal(false);
    expect(await repo.historicallyDelivered(claim, 2, 'other', time, 'personal')).equal(false);
  });
  it('requires review for an old token, arbitrates competing claims and resumes without a second Apple write', async () => {
    const repo = new AppleRecoveryDao(db);
    expect((await Promise.allSettled([repo.reserve(claim, false, 'period', 20)]))[0]?.status).equal('rejected');
    await repo.approve(claim, 'operator');
    const restarted = new AppleRecoveryDao(db);
    await restarted.reserve(claim, false, 'period', 20);
    expect((await Promise.allSettled([restarted.reserve({ ...claim, destination: 3 }, true, 'period', 20)]))[0]?.status).equal('rejected');
    expect(await restarted.beginTokenUpdate(claim)).equal(true);
    expect(await repo.beginTokenUpdate(claim)).equal(false);
    await restarted.link(claim);
    expect((await db('billing_subscriptions').first()).billing_account_id).equal(2);
    expect(await repo.cutover(claim, 2)).deep.equal({ time: 20, suppressCredit: true, transaction: 'period' });
  });
  it('only admits a verified new purchase after deletion and scopes delivery to the exact owner, product, environment and period', async () => {
    const repo = new AppleRecoveryDao(db);
    expect((await Promise.allSettled([repo.reserve(claim, true, 'period', 5)]))[0]?.status).equal('rejected');
    await repo.reserve(claim, true, 'period', 30);
    await repo.link(claim);
    expect((await repo.cutover(claim, 2))?.suppressCredit).equal(false);
    await repo.recordDelivery(claim, 2, 'period', 'personal');
    await repo.recordDelivery(claim, 2, 'period', 'personal');
    expect(await repo.delivered(claim, 2, 'period', 'personal')).equal(true);
    expect(await repo.delivered(claim, 1, 'period', 'personal')).equal(false);
    expect(await repo.delivered(claim, 2, 'other', 'personal')).equal(false);
    expect(await repo.delivered({ ...claim, environment: 'production' }, 2, 'period', 'personal')).equal(false);
  });
});
