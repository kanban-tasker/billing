import sinon from 'sinon';
import { configService } from '../../src/config.js';
import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import { UsageDao } from '../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { SubscriptionDao } from '../../src/modules/subscriptions/infrastructure/persistence/SubscriptionDao.js';
import { up as usageMigration } from '../../src/db/migrations/20260515000100_usage_credits_and_metronome.js';
import { up as accountingMigration } from '../../src/db/migrations/20260805000100_ai_usage_accounting.js';

const url = process.env.INTEGRITY_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('UsageIntegrity PostgreSQL', function () {
  this.timeout(20_000);
  let admin: Knex;
  let a: Knex;
  let b: Knex;
  let schema: string;
  let account: number;
  let first: UsageDao;
  let second: UsageDao;

  beforeEach(async () => {
    if (!url || !new URL(url).pathname.startsWith('/billing_integrity')) throw new Error('Use a disposable billing_integrity database.');
    schema = 'integrity_' + randomUUID().replaceAll('-', '');
    admin = knex({ client: 'pg', connection: url, pool: { min: 0, max: 2 } });
    await admin.schema.createSchema(schema);
    a = knex({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 3 } });
    b = knex({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 3 } });
    await a.schema.createTable('billing_accounts', table => {
      table.increments('id'); table.string('product_code'); table.string('external_account_id'); table.timestamp('deleted_at');
    });
    await a.schema.createTable('billing_subscriptions', table => {
      table.increments('id'); table.integer('billing_account_id'); table.string('product_code'); table.string('provider');
      table.string('provider_environment'); table.string('provider_subscription_id'); table.string('status');
      table.timestamp('current_period_start'); table.timestamp('current_period_end'); table.timestamp('updated_at');
      table.boolean('cancel_at_period_end').defaultTo(false);
    });
    await a.schema.createTable('billing_plan_access_grants', table => {
      table.integer('billing_account_id'); table.string('product_code'); table.string('status'); table.string('reason_code');
      table.timestamp('starts_at'); table.timestamp('expires_at');
    });
    await usageMigration(a); await accountingMigration(a);
    const [row] = await a('billing_accounts').insert({ product_code: 'test', external_account_id: 'a' }).returning('id');
    account = Number(row.id); first = new UsageDao(a); second = new UsageDao(b);
    await first.grantCredits({ productCode: 'test', billingAccountId: account, meterCode: 'credits', grantType: 'purchased_topup', amount: 100, sourceProvider: 'stripe', sourceType: 'purchase', sourceId: 'test-purchase' });
  });

  afterEach(async () => {
    sinon.restore();
    await Promise.all([a?.destroy(), b?.destroy()]);
    if (admin && schema) await admin.schema.dropSchemaIfExists(schema, true);
    await admin?.destroy();
  });

  const reserve = (dao: UsageDao, key: string, quantity: number) => dao.reserve({
    productCode: 'test', billingAccountId: account, externalAccountId: 'a', accountId: 'a', meterCode: 'credits',
    featureKey: 'test', quantity, idempotencyKey: key, expiresAt: new Date(Date.now() + 300_000)
  });
  const commit = (dao: UsageDao, row: Record<string, unknown>, actualQuantity?: number) => dao.commit({
    reservationId: String(row.reservation_id), productCode: 'test', ...(actualQuantity === undefined ? {} : { actualQuantity })
  });
  const revoke = (dao: UsageDao) => dao.revokeUnspentBySource({ productCode: 'test', billingAccountId: account,
    sourceProvider: 'stripe', sourceType: 'purchase', sourceId: 'test-purchase', reason: 'test refund' });

  async function summaryAfterLockedChange(change: (transaction: Knex.Transaction) => Promise<void>) {
    const queries: string[] = [];
    const transaction = await a.transaction();
    await transaction('billing_accounts').where({ id: account }).forUpdate().first();
    const lockRequested = new Promise<void>(resolve => {
      b.on('query', ({ sql }: { sql: string }) => {
        queries.push(sql);
        if (sql.includes('billing_accounts') && /for update/i.test(sql)) resolve();
      });
    });
    const summary = second.summary('test', 'a', 'credits');
    try {
      await Promise.race([lockRequested, summary.then(() => expect.fail('Summary bypassed the account lock'))]);
      await change(transaction);
    } finally {
      await transaction.commit();
    }
    return { result: await summary, queries };
  }

  it('returns the updated usage summary only after the account lock is acquired', async () => {
    const committed = await reserve(first, 'spent', 12);
    await commit(first, committed);
    await reserve(first, 'pending', 8);
    const { result, queries } = await summaryAfterLockedChange(async transaction => {
      await transaction('billing_usage_reservations').where({ status: 'reserved' }).update({ status: 'released' });
    });
    expect(result.balance).to.include({ granted: 100, used: 12, reserved: 0, remaining: 88 });
    expect(queries.filter(sql => /from .billing_accounts./i.test(sql))).to.have.length(2);
    const access = queries.filter(sql => sql.includes('billing_subscriptions'));
    expect(access).to.have.length(2);
    expect(access.every(sql => sql.includes('billing_plan_access_grants'))).to.equal(true);
    expect(queries.filter(sql => sql.includes('billing_usage_period_balances') && /sum\(/i.test(sql))).to.have.length(1);
    expect(await a('billing_usage_period_balances').where({ billing_account_id: account })).to.have.length(1);
  });

  it('preserves open-ended subscription priority and updates only its nullable period under contention', async () => {
    const scope = { product_code: 'test', billing_account_id: account };
    const now = Date.now();
    const periodStart = new Date(now - 120_000);
    const replacementStart = new Date(now - 60_000);
    const replacementEnd = new Date(now + 360_000);
    await a('billing_plan_access_grants').insert({
      ...scope, status: 'active', reason_code: 'missed_subscription_period',
      starts_at: replacementStart, expires_at: replacementEnd
    });
    await a('billing_subscriptions').insert({
      ...scope, provider: 'stripe', provider_environment: 'default', provider_subscription_id: 'primary',
      status: 'trialing', current_period_start: periodStart, current_period_end: null
    });
    const results = await Promise.all([first.summary('test', 'a', 'credits'), second.summary('test', 'a', 'credits')]);
    for (const result of results) {
      expect(result.activeSubscription).to.include({ provider_subscription_id: 'primary', current_period_end: null });
      expect(result.balance).to.deep.include({ periodStart, periodEnd: null, remaining: 100 });
    }
    const periods = a('billing_usage_period_balances').where({ ...scope, meter_code: 'credits' });
    expect(await periods.clone().whereNull('period_start').whereNull('period_end')).to.have.length(1);
    expect(await periods.clone().where({ period_start: periodStart }).whereNull('period_end')).to.have.length(1);
    await a('billing_subscriptions').where(scope).update({ status: 'expired' });
    const fallback = await first.summary('test', 'a', 'credits');
    expect(fallback.activeSubscription).to.deep.equal({
      current_period_start: replacementStart, current_period_end: replacementEnd
    });
    await a('billing_plan_access_grants').where(scope).update({ status: 'revoked' });
    const expired = await first.summary('test', 'a', 'credits');
    expect(expired.activeSubscription).to.equal(undefined);
    expect(expired.balance).to.include({ periodStart: null, periodEnd: null, remaining: 100 });
    expect(await periods).to.have.length(3);
  });

  it('does not read or maintain usage for an identity detached while waiting for the lock', async () => {
    const { result, queries } = await summaryAfterLockedChange(async transaction => {
      await transaction('billing_accounts').where({ id: account }).update({ external_account_id: 'detached' });
    });
    expect(result).to.deep.equal({
      account: null, grants: [], events: [], daily: [],
      balance: { granted: 0, used: 0, reserved: 0, remaining: 0 }
    });
    expect(queries.some(sql => /billing_(credit|usage)_/.test(sql))).to.equal(false);
  });

  it('admits only one competing reservation for 80 of 100 credits', async () => {
    const results = await Promise.allSettled([reserve(first, 'a', 80), reserve(second, 'b', 80)]);
    expect(results.filter(result => result.status === 'fulfilled')).to.have.length(1);
    expect(await a('billing_usage_reservations')).to.have.length(1);
    expect(await first.available('test', account, 'credits')).to.equal(20);
  });

  it('commits two valid 40-credit reservations with exactly 20 remaining', async () => {
    const left = await reserve(first, 'a', 40); const right = await reserve(first, 'b', 40);
    await Promise.all([commit(first, left), commit(second, right)]);
    expect(await first.available('test', account, 'credits')).to.equal(20);
    const events = await a('billing_usage_events'); expect(events).to.have.length(2);
    expect(events.reduce((sum, row) => sum + Number(row.quantity), 0)).to.equal(80);
    expect(Number((await a('billing_usage_daily_summaries').first()).quantity)).to.equal(80);
  });

  it('deduplicates simultaneous reservations and preserves the original hold', async () => {
    const [left, right] = await Promise.all([reserve(first, 'same', 40), reserve(second, 'same', 40)]);
    expect(left.reservation_id).to.equal(right.reservation_id);
    expect(new Date(String(left.expires_at)).getTime()).to.equal(new Date(String(right.expires_at)).getTime());
    const mismatch = await Promise.allSettled([reserve(second, 'same', 41)]);
    expect(mismatch[0]?.status).to.equal('rejected');
  });

  it('deduplicates commits and rejects a different committed quantity', async () => {
    const row = await reserve(first, 'a', 40);
    const [left, right] = await Promise.all([commit(first, row, 30), commit(second, row, 30)]);
    expect(left.event.usage_event_id).to.equal(right.event.usage_event_id);
    expect(await first.available('test', account, 'credits')).to.equal(70);
    expect((await Promise.allSettled([commit(second, row, 31)]))[0]?.status).to.equal('rejected');
  });

  for (const winner of ['commit', 'release', 'expiry', 'revoke'] as const) {
    it('serializes commit against ' + winner + ' with the first account lock winning', async () => {
      const row = await reserve(first, 'a', 40);
      const transaction = await a.transaction();
      await transaction('billing_accounts').where({ id: account }).forUpdate().first();
      const scoped = new UsageDao(transaction);
      const losing = winner === 'commit'
        ? second.release({ reservationId: String(row.reservation_id), productCode: 'test' })
        : commit(second, row);
      // Attach rejection handling before releasing the barrier.
      const result = Promise.allSettled([losing]);
      if (winner === 'commit') await commit(scoped, row);
      if (winner === 'release') await scoped.release({ reservationId: String(row.reservation_id), productCode: 'test' });
      if (winner === 'expiry') {
        await transaction('billing_usage_reservations').where({ id: row.id }).update({ expires_at: new Date(Date.now() - 1000) });
        await scoped.available('test', account, 'credits');
      }
      if (winner === 'revoke') await revoke(scoped);
      await transaction.commit();
      const [outcome] = await result;
      expect(outcome?.status).to.equal(winner === 'commit' ? 'fulfilled' : 'rejected');
      expect(await a('billing_usage_events')).to.have.length(winner === 'commit' ? 1 : 0);
      expect(Number((await a('billing_credit_grants').first()).remaining_amount)).to.equal(winner === 'commit' ? 60 : winner === 'revoke' ? 0 : 100);
    });
  }

  it('keeps committed spending terminal when expiry and refund run afterward', async () => {
    const row = await reserve(first, 'a', 40);
    await commit(first, row);
    await a('billing_usage_reservations').where({ id: row.id }).update({ expires_at: new Date(Date.now() - 1000) });
    await second.expireStale(); await revoke(second);
    await second.release({ reservationId: String(row.reservation_id), productCode: 'test' });
    expect((await a('billing_usage_reservations').first()).status).to.equal('committed');
    expect(Number((await a('billing_usage_events').first()).quantity)).to.equal(40);
    expect(await first.available('test', account, 'credits')).to.equal(0);
  });

  it('waits for the account lock before cancelling subscriptions', async () => {
    await a('billing_subscriptions').insert({ billing_account_id: account, product_code: 'test', status: 'active' });
    const transaction = await a.transaction();
    await transaction('billing_accounts').where({ id: account }).forUpdate().first();
    let finished = false;
    const cancellation = new SubscriptionDao(b).cancelActiveForAccount('test', 'a').finally(() => { finished = true; });
    const outcome = Promise.allSettled([cancellation]);
    try {
      for (let attempt = 0; attempt < 100 && !finished; attempt++) {
        const waiting = await a.raw("select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%billing_accounts%'");
        if (waiting.rows[0].count > 0) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(finished, 'cancellation must not bypass the held account lock').to.equal(false);
      expect((await transaction('billing_subscriptions').first()).status).to.equal('active');
    } finally {
      await transaction.commit();
      await outcome;
    }
    expect((await outcome)[0]?.status).to.equal('fulfilled');
    expect((await a('billing_subscriptions').first()).status).to.equal('canceled');
  });

  it('refreshes each expired account and meter once per candidate batch', async () => {
    await reserve(first, 'expiry-one', 10);
    await reserve(first, 'expiry-two', 10);
    await reserve(first, 'expiry-three', 10);
    await a('billing_usage_reservations').update({ expires_at: new Date(Date.now() - 1000) });
    const locks: string[] = [];
    const record = (query: { sql: string }) => {
      if (query.sql.includes('billing_accounts') && query.sql.includes('for update')) locks.push(query.sql);
    };
    a.on('query', record);
    try {
      expect(await first.expireStale()).to.equal(3);
      expect(locks).to.have.length(1);
    } finally { a.removeListener('query', record); }
    expect(await first.available('test', account, 'credits')).to.equal(100);
  });

  it('rejects included-credit spending after account subscription cancellation', async () => {
    await a('billing_subscriptions').insert({ billing_account_id: account, product_code: 'test',
      provider: 'stripe', provider_subscription_id: 'sub-cancel', status: 'active',
      current_period_start: new Date(Date.now() - 1000), current_period_end: new Date(Date.now() + 300_000) });
    await a('billing_credit_grants').update({ grant_type: 'monthly_subscription', source_type: 'subscription', source_id: 'stripe:default:sub-cancel:period' });
    const held = await reserve(first, 'before-cancel', 40);
    const transaction = await a.transaction();
    await transaction('billing_accounts').where({ id: account }).forUpdate().first();
    const spending = Promise.allSettled([commit(second, held), reserve(second, 'during-cancel', 20)]);
    try {
      await new SubscriptionDao(transaction).cancelActiveForAccount('test', 'a');
    } finally { await transaction.commit(); }
    expect((await spending).map(result => result.status)).to.deep.equal(['rejected', 'rejected']);
    expect(await a('billing_usage_events')).to.have.length(0);
    expect(await first.available('test', account, 'credits')).to.equal(0);
  });

  it('repeats independent reservation races without exceeding the funded balance', async () => {
    for (let iteration = 0; iteration < 20; iteration++) {
      const results = await Promise.allSettled([reserve(first, `left-${iteration}`, 80), reserve(second, `right-${iteration}`, 80)]);
      expect(results.filter(result => result.status === 'fulfilled')).to.have.length(1);
      const successful = results.find(result => result.status === 'fulfilled');
      if (successful?.status !== 'fulfilled') throw new Error('No reservation succeeded.');
      await first.release({ reservationId: String(successful.value.reservation_id), productCode: 'test' });
      expect(await second.available('test', account, 'credits')).to.equal(100);
    }
  });

  it('rolls back a severed database connection and safely retries the commit', async () => {
    const isolated = knex({ client: 'pg', connection: url!, searchPath: [schema], pool: { min: 0, max: 1 } });
    const row = await reserve(first, 'disconnect', 40);
    const blocker = await a.transaction();
    try {
      await blocker('billing_accounts').where({ id: account }).forUpdate().first();
      const pid = Number((await isolated.raw('select pg_backend_pid() as pid')).rows[0].pid);
      const operation = Promise.allSettled([commit(new UsageDao(isolated), row)]);
      for (let i = 0; i < 50; i++) {
        const activity = await admin('pg_stat_activity').where({ pid }).first();
        if (activity?.wait_event_type === 'Lock') break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await admin.raw('select pg_terminate_backend(?)', [pid]);
      expect((await operation)[0]?.status).to.equal('rejected');
      await blocker.commit();
      expect(await a('billing_usage_events')).to.have.length(0);
      expect(Number((await a('billing_credit_grants').first()).remaining_amount)).to.equal(100);
      await commit(second, row);
      expect(await first.available('test', account, 'credits')).to.equal(60);
    } finally { if (!blocker.isCompleted()) await blocker.rollback(); await isolated.destroy(); }
  });

  it('does not block account B while account A is locked', async () => {
    const [other] = await a('billing_accounts').insert({ product_code: 'test', external_account_id: 'b' }).returning('id');
    const transaction = await a.transaction();
    await transaction('billing_accounts').where({ id: account }).forUpdate().first();
    try {
      await second.grantCredits({ productCode: 'test', billingAccountId: Number(other.id), meterCode: 'credits', grantType: 'admin_grant', amount: 5 });
      expect(await second.available('test', Number(other.id), 'credits')).to.equal(5);
    } finally { await transaction.rollback(); }
  });

  for (const table of ['billing_credit_grants', 'billing_usage_events', 'billing_usage_reservations', 'billing_usage_daily_summaries', 'billing_usage_period_balances', 'billing_usage_outbox']) {
    it('rolls back and recovers after a persistence failure at ' + table, async () => {
      if (table === 'billing_usage_outbox') {
        sinon.stub(configService, 'getString').callThrough().withArgs('usage.sink').returns('metronome');
        sinon.stub(configService, 'getBoolean').callThrough().withArgs('usage.metronome.enabled').returns(true);
      }
      const row = await reserve(first, 'a', 40);
      await a.raw("CREATE FUNCTION fail_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected test failure'; END $$");
      await a.raw('CREATE TRIGGER fail_write BEFORE INSERT OR UPDATE ON ?? FOR EACH ROW EXECUTE FUNCTION fail_write()', [table]);
      expect((await Promise.allSettled([commit(first, row)]))[0]?.status).to.equal('rejected');
      expect(Number((await a('billing_credit_grants').first()).remaining_amount)).to.equal(100);
      expect(await a('billing_usage_events')).to.have.length(0);
      expect((await a('billing_usage_reservations').first()).status).to.equal('reserved');
      await a.raw('DROP TRIGGER fail_write ON ??', [table]);
      await commit(second, row);
      expect(await first.available('test', account, 'credits')).to.equal(60);
    });
  }
});
