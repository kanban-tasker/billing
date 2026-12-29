import { up as migrateReviewAccess } from '../../../../../../src/db/migrations/20260803000100_store_review_access_compatibility.js';
import { up as migrateExportClaims } from '../../../../../../src/db/migrations/20260919000200_usage_export_claims.js';
import { expect } from 'chai';
import { UsageRepositoryImpl } from '../../../../../../src/modules/usage/infrastructure/persistence/UsageRepositoryImpl.js';
import knex from 'knex';
import type { Knex } from 'knex';
import { up as migrateUsage } from '../../../../../../src/db/migrations/20260515000100_usage_credits_and_metronome.js';
import { up as migrateAiUsageAccounting } from '../../../../../../src/db/migrations/20260805000100_ai_usage_accounting.js';
import { UsageDao } from '../../../../../../src/modules/usage/infrastructure/persistence/UsageDao.js';

describe('UsageDao', () => {
  let db: Knex;
  let dao: UsageDao;
  let billingAccountId: number;

  beforeEach(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('billing_accounts', (table) => {
      table.increments('id').primary();
      table.string('product_code').notNullable();
      table.string('external_account_id').notNullable();
    });
    await db.schema.createTable('billing_subscriptions', (table) => {
      table.increments('id').primary();
      table.integer('billing_account_id').notNullable();
      table.string('product_code').notNullable();
      table.string('plan_code').notNullable();
      table.string('provider').notNullable();
      table.string('provider_environment').nullable();
      table.string('provider_subscription_id').notNullable();
      table.string('status').notNullable();
      table.timestamp('current_period_start');
      table.timestamp('current_period_end');
      table.boolean('cancel_at_period_end').notNullable().defaultTo(false);
      table.timestamp('updated_at').notNullable().defaultTo(db.fn.now());
    });
    await migrateReviewAccess(db);
    await migrateUsage(db);
    await migrateAiUsageAccounting(db);
    await migrateExportClaims(db);
    const [id] = await db('billing_accounts').insert({ product_code: 'example_notes', external_account_id: 'user_1' });
    billingAccountId = Number(id);
    dao = new UsageDao(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  describe('retryOutbox', () => {
    async function seed(status: string, lastError: string | null) {
      await db('billing_usage_events').insert({
        usage_event_id: 'retry-event',
        product_code: 'example_notes',
        billing_account_id: billingAccountId,
        external_account_id: 'user_1',
        meter_code: 'ai_credits',
        feature_key: 'ai.chat',
        quantity: 1
      });
      const [id] = await db('billing_usage_outbox').insert({
        usage_event_id: 'retry-event',
        sink: 'metronome',
        status,
        attempts: 4,
        last_error: lastError
      });
      return Number(id);
    }
    it('does not resurrect a row exported after an operator loaded it', async () => {
      const id = await seed('retrying', 'delivery failed');
      expect((await dao.listOutbox())[0]?.status).to.equal('retrying');
      const [claimed] = await dao.claimOutbox('metronome', 1, 'test-worker');
      expect(claimed).not.to.equal(undefined);
      await dao.markOutboxExported(id, claimed!.claim);
      const exported = await db('billing_usage_outbox').where({ id }).first();
      expect(await dao.retryOutbox(id)).to.equal(0);
      expect(await db('billing_usage_outbox').where({ id }).first()).to.deep.equal(exported);
    });
    for (const [status, lastError, eligible] of [
      ['dead_letter', null, true],
      ['retrying', 'delivery failed', true],
      ['retrying', null, false],
      ['retrying', '', false],
      ['pending', 'old error', false],
      ['exported', 'old error', false]
    ] as const) {
      it('conditionally retries ' + status + ' with error ' + String(lastError), async () => {
        const id = await seed(status, lastError);
        const before = await db('billing_usage_outbox').where({ id }).first();
        expect(await dao.retryOutbox(id)).to.equal(eligible ? 1 : 0);
        const after = await db('billing_usage_outbox').where({ id }).first();
        if (eligible) {
          expect(after).to.include({ status: 'pending', last_error: null, attempts: 4 });
          expect(await dao.retryOutbox(id)).to.equal(0);
          const [claimed] = await dao.claimOutbox('metronome', 1, 'test-worker');
          expect(claimed).not.to.equal(undefined);
          await dao.markOutboxExported(id, claimed!.claim);
          expect(await dao.retryOutbox(id)).to.equal(0);
        } else expect(after).to.deep.equal(before);
      });
    }
  });

  describe('reserve', () => {
    it('replays accepted reservations before insufficient-credit checks and keeps mismatches uncertain', async () => {
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'purchased_topup',
        amount: 1,
        sourceType: 'fixture',
        sourceId: 'reserve-replay'
      });

      const input = {
        productCode: 'example_notes',
        billingAccountId,
        accountId: 'user_1',
        externalAccountId: 'user_1',
        meterCode: 'ai_credits',
        featureKey: 'ai.chat',
        quantity: 1,
        idempotencyKey: 'accepted-reservation',
        expiresAt: new Date(Date.now() + 60_000)
      };

      const accepted = await dao.reserve(input);

      expect(await dao.available('example_notes', billingAccountId, 'ai_credits')).to.equal(0);
      expect(await dao.reserve(input)).to.deep.equal(accepted);

      try {
        await dao.reserve({ ...input, quantity: 2 });
        expect.fail('A different payload must not reuse the accepted identity');
      } catch (error) {
        expect(error).to.include({ status: 409, code: undefined });
      }

      expect(await db('billing_usage_reservations')).to.have.length(1);
    });
  });

  it('does not commit or release a reservation owned by another tracked account', async () => {
    await db('billing_usage_reservations').insert({
      reservation_id: 'owned-reservation', product_code: 'example_notes', billing_account_id: billingAccountId,
      external_account_id: 'user_1', meter_code: 'ai_credits', feature_key: 'ai.chat', reserved_quantity: 1,
      status: 'reserved', idempotency_key: 'owned-request', expires_at: new Date(Date.now() + 60_000)
    });
    const input = { productCode: 'example_notes', accountId: 'other', reservationId: 'owned-reservation' };
    for (const result of await Promise.allSettled([dao.commit(input), dao.release(input)])) {
      expect(result.status).equal('rejected');
      if (result.status === 'rejected') expect(result.reason).include({ status: 404 });
    }
    expect((await db('billing_usage_reservations').first()).status).equal('reserved');
    expect(await db('billing_usage_events')).have.length(0);
  });

  describe('available', () => {
    it('keeps future review credits unavailable until their start date', async () => {
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'purchased_topup',
        amount: 100,
        sourceType: 'review',
        sourceId: 'future-review',
        periodStart: new Date(Date.now() + 86_400_000)
      });
      expect(await dao.available('example_notes', billingAccountId, 'ai_credits')).to.equal(0);
      expect((await dao.summary('example_notes', 'user_1', 'ai_credits')).balance).to.include({ remaining: 0 });
      expect(await dao.creditBalances('example_notes', billingAccountId, 'ai_credits')).to.deep.equal({
        purchasedTopUpRemaining: 0,
        totalRemaining: 0
      });
      const summary = await new UsageRepositoryImpl(dao).summary('example_notes', 'user_1', 'ai_credits');
      expect(summary.remaining).to.equal(0);
      expect(summary.breakdown?.totalActive.remainingAmount).to.equal(0);
      expect(summary.grants).to.have.length(1);

      try {
        await dao.reserve({
          productCode: 'example_notes',
          billingAccountId,
          accountId: 'user_1',
          externalAccountId: 'user_1',
          meterCode: 'ai_credits',
          featureKey: 'ai.chat',
          quantity: 1,
          idempotencyKey: 'future-credit',
          expiresAt: new Date(Date.now() + 60_000)
        });
        expect.fail('Future credits must not reserve');
      } catch (error) {
        expect((error as Error).message).to.contain('Insufficient');
        expect(error).to.include({ status: 409, code: 'usage_credits_insufficient' });
      }

      expect(await db('billing_usage_reservations')).to.have.length(0);

      await db('billing_credit_grants').update({ period_start: new Date(Date.now() - 1000) });
      expect(await dao.available('example_notes', billingAccountId, 'ai_credits')).to.equal(100);
    });

    it('preserves but freezes rollover credits while Personal is inactive', async () => {
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 250,
        sourceProvider: 'stripe',
        sourceType: 'subscription',
        sourceId: 'stripe:default:sub_1:period_1',
        expiresAt: null,
        usePeriodEndAsExpiry: false,
        metadata: { includedCreditRollover: true, includedCreditRolloverPolicyVersion: 1 }
      });

      expect(await dao.available('example_notes', billingAccountId, 'ai_credits')).to.equal(0);
      expect((await db('billing_credit_grants').first())?.status).to.equal('active');
    });

    it('freezes rollover credits when an active-status subscription period has elapsed', async () => {
      await db('billing_subscriptions').insert({
        product_code: 'example_notes',
        billing_account_id: billingAccountId,
        plan_code: 'personal_monthly',
        provider: 'google_play',
        provider_environment: 'test',
        provider_subscription_id: 'subscription_1',
        status: 'active',
        current_period_start: new Date(Date.now() - 10 * 60_000),
        current_period_end: new Date(Date.now() - 60_000)
      });
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 250,
        sourceProvider: 'google_play',
        sourceType: 'subscription',
        sourceId: 'google_play:test:subscription_1:period_1',
        expiresAt: null,
        usePeriodEndAsExpiry: false,
        metadata: { includedCreditRollover: true, includedCreditRolloverPolicyVersion: 1 }
      });

      expect(await dao.available('example_notes', billingAccountId, 'ai_credits')).to.equal(0);
      expect((await db('billing_credit_grants').first())?.status).to.equal('active');
    });

    it('expires stale credit grants before reporting available balance', async () => {
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 100,
        expiresAt: new Date(Date.now() - 60_000)
      });

      const available = await dao.available('example_notes', billingAccountId, 'ai_credits');
      const [grant] = await db('billing_credit_grants').select('status');

      expect(available).to.equal(0);
      expect(grant?.status).to.equal('expired');
    });
  });

  describe('commit', () => {
    it('spends the oldest included rollover grant before the current period and purchased credits', async () => {
      await db('billing_subscriptions').insert({
        product_code: 'example_notes',
        billing_account_id: billingAccountId,
        plan_code: 'personal_monthly',
        provider: 'stripe',
        provider_environment: 'default',
        provider_subscription_id: 'sub_1',
        status: 'active'
      });
      const common = {
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription' as const,
        amount: 250,
        sourceProvider: 'stripe' as const,
        sourceType: 'subscription',
        usePeriodEndAsExpiry: false,
        metadata: { includedCreditRollover: true, includedCreditRolloverPolicyVersion: 1 }
      };
      await dao.grantCredits({
        ...common,
        sourceId: 'stripe:default:sub_1:old',
        periodStart: new Date('2026-05-01T00:00:00Z')
      });
      await dao.grantCredits({
        ...common,
        sourceId: 'stripe:default:sub_1:current',
        periodStart: new Date('2026-06-01T00:00:00Z')
      });
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'purchased_topup',
        amount: 500,
        sourceProvider: 'stripe',
        sourceType: 'purchase',
        sourceId: 'stripe:default:pi_1'
      });
      const reservation = await dao.reserve({
        productCode: 'example_notes',
        billingAccountId,
        accountId: 'user_1',
        externalAccountId: 'user_1',
        meterCode: 'ai_credits',
        featureKey: 'ai.chat',
        quantity: 300,
        idempotencyKey: 'rollover-spend',
        expiresAt: new Date(Date.now() + 60_000)
      });

      await dao.commit({ reservationId: String(reservation.reservation_id), actualQuantity: 300 });

      const grants = await db('billing_credit_grants').orderBy('id');
      expect(grants.map((grant) => Number(grant.remaining_amount))).to.deep.equal([0, 200, 500]);
    });

    it('commits actual usage, releases the unused reservation, and persists bounded token details', async () => {
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 10
      });
      const reservation = await dao.reserve({
        productCode: 'example_notes',
        billingAccountId,
        accountId: 'user_1',
        externalAccountId: 'user_1',
        meterCode: 'ai_credits',
        featureKey: 'ai.chat',
        quantity: 6,
        idempotencyKey: 'actual-usage-reservation',
        expiresAt: new Date(Date.now() + 60_000)
      });

      const result = await dao.commit({
        reservationId: String(reservation.reservation_id),
        actualQuantity: 3,
        inputTokens: 1_000,
        cachedInputTokens: 500,
        cacheWriteTokens: 100,
        outputTokens: 50,
        pricingPolicyVersion: 'luna-2026-08-v1'
      });

      expect(result.remainingQuantity).to.equal(7);
      expect(result.event).to.include({
        quantity: 3,
        input_tokens: 1_000,
        cached_input_tokens: 500,
        cache_write_tokens: 100,
        output_tokens: 50,
        pricing_policy_version: 'luna-2026-08-v1'
      });
    });

    it('rejects a commit above the reserved maximum', async () => {
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 10
      });
      const reservation = await dao.reserve({
        productCode: 'example_notes',
        billingAccountId,
        accountId: 'user_1',
        externalAccountId: 'user_1',
        meterCode: 'ai_credits',
        featureKey: 'ai.chat',
        quantity: 3,
        idempotencyKey: 'over-reservation',
        expiresAt: new Date(Date.now() + 60_000)
      });

      let error: unknown;
      try {
        await dao.commit({ reservationId: String(reservation.reservation_id), actualQuantity: 4 });
      } catch (caught) {
        error = caught;
      }

      expect(error).to.be.instanceOf(Error);
      expect((error as Error).message).to.contain('cannot exceed the reserved quantity');
    });
  });

  describe('summary', () => {
    it('returns empty usage for an unknown product or account without starting maintenance', async () => {
      const queries: string[] = [];
      db.on('query', ({ sql }: { sql: string }) => queries.push(sql));
      for (const [product, account] of [['example_notes', 'missing'], ['other', 'user_1']] as const) {
        const summary = await dao.summary(product, account, 'ai_credits');
        expect(summary).to.deep.equal({
          account: null, grants: [], events: [], daily: [],
          balance: { granted: 0, used: 0, reserved: 0, remaining: 0 }
        });
      }
      expect(queries).to.have.length(2);
      expect(queries.every(sql => /^select/i.test(sql) && sql.includes('billing_accounts'))).to.equal(true);
    });

    it('keeps independent event and reservation totals scoped while avoiding redundant reads', async () => {
      const scope = { productCode: 'example_notes', billingAccountId, meterCode: 'ai_credits' };
      await dao.grantCredits({ ...scope, grantType: 'purchased_topup', amount: 100 });
      const reserve = (idempotencyKey: string, quantity: number) => dao.reserve({
        ...scope, accountId: 'user_1', externalAccountId: 'user_1', featureKey: 'ai.chat',
        idempotencyKey, quantity, expiresAt: new Date(Date.now() + 60_000)
      });
      for (const quantity of [4, 7]) {
        const reservation = await reserve('spent-' + quantity, quantity);
        await dao.commit({ reservationId: String(reservation.reservation_id), actualQuantity: quantity });
      }
      await reserve('first-hold', 3);
      await reserve('second-hold', 5);
      const [otherAccount] = await db('billing_accounts').insert({ product_code: 'example_notes', external_account_id: 'user_2' });
      const other = { product_code: 'example_notes', billing_account_id: otherAccount,
        external_account_id: 'user_2', meter_code: 'ai_credits', feature_key: 'ai.chat' };
      await db('billing_usage_events').insert({ ...other, usage_event_id: 'other-event', quantity: 50 });
      await db('billing_usage_reservations').insert({
        ...other, reservation_id: 'other-hold', idempotency_key: 'unrelated', reserved_quantity: 50,
        expires_at: new Date(Date.now() + 60_000)
      });

      const queries: string[] = [];
      db.on('query', ({ sql }: { sql: string }) => queries.push(sql));
      const result = await dao.summary('example_notes', 'user_1', 'ai_credits');
      expect(result.balance).to.include({ granted: 100, used: 11, reserved: 8, remaining: 81 });
      expect(result.account).to.include({ id: billingAccountId, external_account_id: 'user_1' });
      expect(result.events).to.have.length(2);
      expect(queries.filter(sql => /from .billing_accounts./i.test(sql))).to.have.length(2);
      expect(queries.filter(sql => /sum\(/i.test(sql))).to.have.length(1);
      // Access is still checked for the balance and the final snapshot, even without monthly grants.
      expect(queries.filter(sql => sql.includes('billing_subscriptions'))).to.have.length(2);
      expect(queries.filter(sql => sql.includes('billing_plan_access_grants'))).to.have.length(2);
      expect(queries.filter(sql => sql.includes('billing_subscriptions') && sql.includes('billing_plan_access_grants')))
        .to.have.length(2);
      expect(queries.filter(sql => sql.includes('billing_usage_period_balances') && /sum\(/i.test(sql))).to.have.length(1);
      expect(await db('billing_usage_period_balances').where({ billing_account_id: billingAccountId })).to.have.length(1);
    });

    it('selects only the latest active missed period for this product and account', async () => {
      const now = Date.now();
      const start = new Date(now - 30_000);
      const end = new Date(now + 120_000);
      const otherEnd = new Date(now + 180_000);
      const base = {
        product_code: 'example_notes', billing_account_id: billingAccountId, plan_code: 'personal_monthly',
        grant_type: 'replacement', reason_code: 'missed_subscription_period', status: 'active',
        starts_at: start, expires_at: otherEnd, created_by_subject: 'test'
      };
      const [other] = await db('billing_accounts').insert({ product_code: 'example_notes', external_account_id: 'other' });
      await db('billing_plan_access_grants').insert([
        { ...base, idempotency_key: 'first', expires_at: new Date(now + 60_000) },
        { ...base, idempotency_key: 'current', expires_at: end },
        { ...base, idempotency_key: 'wrong-reason', reason_code: 'review' },
        { ...base, idempotency_key: 'future', starts_at: new Date(now + 90_000) },
        { ...base, idempotency_key: 'revoked', status: 'revoked' },
        { ...base, idempotency_key: 'wrong-product', product_code: 'different' },
        { ...base, idempotency_key: 'wrong-account', billing_account_id: other }
      ]);
      const result = await dao.summary('example_notes', 'user_1', 'ai_credits');
      expect(result.balance).to.deep.include({ periodStart: start, periodEnd: end });
      expect(result.activeSubscription).to.have.keys('current_period_start', 'current_period_end');
    });

    it('reuses the persisted balance calculation within the account transaction', async () => {
      await dao.grantCredits({ productCode: 'example_notes', billingAccountId, meterCode: 'ai_credits', grantType: 'purchased_topup', amount: 100 });
      const aggregates: string[] = [];
      db.on('query', (query: { sql: string }) => {
        if (/sum\(/i.test(query.sql) && query.sql.includes('billing_usage_events')) aggregates.push(query.sql);
      });
      const result = await dao.summary('example_notes', 'user_1', 'ai_credits');
      expect(result.balance).to.include({ granted: 100, used: 0, reserved: 0, remaining: 100 });
      const persisted = await db('billing_usage_period_balances').where({ billing_account_id: billingAccountId }).first();
      expect(Number(persisted.remaining)).to.equal(100);
      expect(aggregates).to.have.length(1);
    });

    it('returns monthly grant period dates when SQLite stores dates as milliseconds', async () => {
      const periodStart = new Date(Date.now() - 86_400_000);
      periodStart.setMilliseconds(0);
      const periodEnd = new Date(periodStart.getTime() + 31 * 86_400_000);
      await db('billing_subscriptions').insert({
        product_code: 'example_notes',
        billing_account_id: billingAccountId,
        plan_code: 'personal_monthly',
        provider: 'stripe',
        provider_environment: 'default',
        provider_subscription_id: 'sub_1',
        status: 'active',
        current_period_start: periodStart,
        current_period_end: periodEnd
      });
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 100,
        periodStart,
        periodEnd,
        expiresAt: periodEnd,
        sourceType: 'subscription',
        sourceProvider: 'stripe',
        sourceId: 'stripe:default:sub_1:2026-05-01T00:00:00.000Z'
      });

      const summary = await dao.summary('example_notes', 'user_1', 'ai_credits');

      expect(summary.balance).to.include({ granted: 100, used: 0, reserved: 0, remaining: 100 });
      expect((summary.balance as { periodStart: Date }).periodStart.toISOString()).to.equal(periodStart.toISOString());
      expect((summary.balance as { periodEnd: Date }).periodEnd.toISOString()).to.equal(periodEnd.toISOString());
    });

    it('dedupes replayed subscription period grants but allows the next period', async () => {
      await db('billing_subscriptions').insert({
        product_code: 'example_notes',
        billing_account_id: billingAccountId,
        plan_code: 'personal_monthly',
        provider: 'stripe',
        provider_environment: 'default',
        provider_subscription_id: 'sub_1',
        status: 'active'
      });
      const grantInput = {
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription' as const,
        amount: 100,
        sourceProvider: 'stripe' as const,
        sourceType: 'subscription',
        sourceId: 'stripe:default:sub_1:2026-05-01T00:00:00.000Z'
      };

      await dao.grantCredits(grantInput);
      await dao.grantCredits(grantInput);
      await dao.grantCredits({
        ...grantInput,
        sourceId: 'stripe:default:sub_1:2026-06-01T00:00:00.000Z'
      });

      const summary = await dao.summary('example_notes', 'user_1', 'ai_credits');

      expect(summary.balance).to.include({ granted: 200, remaining: 200 });
      expect((summary.grants as unknown[]).length).to.equal(2);
    });

    it('expires monthly grants that do not belong to the current active subscription', async () => {
      await db('billing_subscriptions').insert([
        {
          product_code: 'example_notes',
          billing_account_id: billingAccountId,
          plan_code: 'personal_monthly',
          provider: 'stripe',
          provider_environment: 'default',
          provider_subscription_id: 'sub_old',
          status: 'canceled'
        },
        {
          product_code: 'example_notes',
          billing_account_id: billingAccountId,
          plan_code: 'personal_monthly',
          provider: 'stripe',
          provider_environment: 'default',
          provider_subscription_id: 'sub_current',
          status: 'active',
          current_period_end: new Date(Date.now() + 31 * 86_400_000)
        }
      ]);
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 250,
        sourceProvider: 'stripe',
        sourceType: 'subscription',
        sourceId: 'stripe:default:sub_old:2026-06-01T00:00:00.000Z',
        expiresAt: new Date(Date.now() + 31 * 86_400_000)
      });
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 250,
        sourceProvider: 'stripe',
        sourceType: 'subscription',
        sourceId: 'stripe:default:sub_current:2026-06-01T00:00:00.000Z',
        expiresAt: new Date(Date.now() + 31 * 86_400_000)
      });
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'purchased_topup' as const,
        amount: 500,
        sourceProvider: 'stripe',
        sourceType: 'purchase',
        sourceId: 'stripe:ch_1'
      });

      const summary = await dao.summary('example_notes', 'user_1', 'ai_credits');
      const grants = summary.grants as Array<{ source_id: string; status: string }>;

      expect(summary.balance).to.include({ granted: 750, remaining: 750 });
      expect(grants.find((grant) => grant.source_id?.includes('sub_old'))?.status).to.equal('expired');
      expect(grants.find((grant) => grant.source_id?.includes('sub_current'))?.status).to.equal('active');
      expect(grants.find((grant) => grant.source_id?.includes('ch_1'))?.status).to.equal('active');
    });

    it('keeps only the current Google Play test period while preserving purchased credits', async () => {
      const currentPeriodStart = new Date(Date.now() - 30_000);
      const currentPeriodEnd = new Date(Date.now() + 300_000);
      await db('billing_subscriptions').insert({
        product_code: 'example_notes',
        billing_account_id: billingAccountId,
        plan_code: 'personal_monthly',
        provider: 'google_play',
        provider_environment: 'test',
        provider_subscription_id: 'play_chain_1',
        status: 'active',
        current_period_start: currentPeriodStart,
        current_period_end: currentPeriodEnd
      });
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 250,
        sourceProvider: 'google_play',
        sourceType: 'subscription',
        sourceId: 'google_play:test:play_chain_1:period_1',
        periodEnd: new Date(Date.now() - 60_000),
        metadata: { providerEnvironment: 'test' }
      });
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 250,
        sourceProvider: 'google_play',
        sourceType: 'subscription',
        sourceId: 'google_play:test:play_chain_1:period_2',
        periodStart: currentPeriodStart,
        periodEnd: currentPeriodEnd,
        metadata: { providerEnvironment: 'test' }
      });
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'purchased_topup',
        amount: 2_000,
        sourceProvider: 'google_play',
        sourceType: 'purchase',
        sourceId: 'google_play:test:purchase_1'
      });

      const summary = await dao.summary('example_notes', 'user_1', 'ai_credits');
      const grants = summary.grants as Array<{ source_id: string; status: string }>;

      expect(summary.balance).to.include({ granted: 2_250, remaining: 2_250 });
      expect(grants.find((grant) => grant.source_id?.endsWith('period_1'))?.status).to.equal('expired');
      expect(grants.find((grant) => grant.source_id?.endsWith('period_2'))?.status).to.equal('active');
      expect(grants.find((grant) => grant.source_id?.includes('purchase_1'))?.status).to.equal('active');
    });

    it('does not cross-match Apple sandbox and production grants', async () => {
      const periodEnd = new Date(Date.now() + 31 * 86_400_000);
      await db('billing_subscriptions').insert({
        product_code: 'example_notes',
        billing_account_id: billingAccountId,
        plan_code: 'personal_monthly',
        provider: 'apple',
        provider_environment: 'sandbox',
        provider_subscription_id: 'original_1',
        status: 'active',
        current_period_end: periodEnd
      });
      for (const environment of ['production', 'sandbox']) {
        await dao.grantCredits({
          productCode: 'example_notes',
          billingAccountId,
          meterCode: 'ai_credits',
          grantType: 'monthly_subscription',
          amount: 250,
          sourceProvider: 'apple',
          sourceType: 'subscription',
          sourceId: `apple:${environment}:original_1:period_1`,
          periodEnd,
          metadata: { providerEnvironment: environment }
        });
      }

      const summary = await dao.summary('example_notes', 'user_1', 'ai_credits');
      const grants = summary.grants as Array<{ source_id: string; status: string }>;

      expect(summary.balance).to.include({ granted: 250, remaining: 250 });
      expect(grants.find((grant) => grant.source_id?.includes('apple:production'))?.status).to.equal('expired');
      expect(grants.find((grant) => grant.source_id?.includes('apple:sandbox'))?.status).to.equal('active');
    });

    it('accepts explicit-environment legacy grants only with matching metadata', async () => {
      const periodEnd = new Date(Date.now() + 31 * 86_400_000);
      await db('billing_subscriptions').insert({
        product_code: 'example_notes',
        billing_account_id: billingAccountId,
        plan_code: 'personal_monthly',
        provider: 'apple',
        provider_environment: 'sandbox',
        provider_subscription_id: 'original_1',
        status: 'active',
        current_period_end: periodEnd
      });
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 250,
        sourceProvider: 'apple',
        sourceType: 'subscription',
        sourceId: 'apple:original_1:legacy_matching',
        periodEnd,
        metadata: { providerEnvironment: 'sandbox' }
      });
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 250,
        sourceProvider: 'apple',
        sourceType: 'subscription',
        sourceId: 'apple:original_1:legacy_ambiguous',
        periodEnd
      });

      const summary = await dao.summary('example_notes', 'user_1', 'ai_credits');
      const grants = summary.grants as Array<{ source_id: string; status: string }>;

      expect(summary.balance).to.include({ granted: 250, remaining: 250 });
      expect(grants.find((grant) => grant.source_id?.endsWith('legacy_matching'))?.status).to.equal('active');
      expect(grants.find((grant) => grant.source_id?.endsWith('legacy_ambiguous'))?.status).to.equal('expired');
    });

    it('expires period-ended monthly grants before reporting summary balances', async () => {
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 100,
        expiresAt: new Date(Date.now() - 60_000)
      });
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'purchased_topup',
        amount: 500
      });

      const summary = await dao.summary('example_notes', 'user_1', 'ai_credits');

      expect(summary.balance).to.include({ granted: 500, remaining: 500 });
      expect(
        (summary.grants as Array<{ status: string }>).filter((grant) => grant.status === 'active').length
      ).to.equal(1);
    });
  });

  describe('expireStale', () => {
    it('expires stale reservations and grants and refreshes balances once per account meter', async () => {
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 100,
        expiresAt: new Date(Date.now() + 60_000)
      });
      await dao.reserve({
        productCode: 'example_notes',
        billingAccountId,
        accountId: 'user_1',
        externalAccountId: 'user_1',
        meterCode: 'ai_credits',
        featureKey: 'ai.chat',
        quantity: 10,
        idempotencyKey: 'reserve-1',
        expiresAt: new Date(Date.now() - 60_000)
      });

      const expired = await dao.expireStale(new Date(Date.now() + 120_000));
      const [reservation] = await db('billing_usage_reservations').select('status');
      const [grant] = await db('billing_credit_grants').select('status');
      const [balance] = await db('billing_usage_period_balances').select('remaining', 'reserved');

      expect(expired).to.equal(2);
      expect(reservation?.status).to.equal('expired');
      expect(grant?.status).to.equal('expired');
      expect(Number(balance?.remaining)).to.equal(0);
      expect(Number(balance?.reserved)).to.equal(0);
    });
  });

  describe('summary', () => {
    it('keeps one period balance when concurrent readers refresh the same active period', async () => {
      const periodStart = new Date(Date.now() - 60_000);
      const periodEnd = new Date(Date.now() + 5 * 60_000);
      await db('billing_subscriptions').insert({
        product_code: 'example_notes',
        billing_account_id: billingAccountId,
        plan_code: 'personal_monthly',
        provider: 'google_play',
        provider_environment: 'production',
        provider_subscription_id: 'subscription_concurrent_summary',
        status: 'active',
        current_period_start: periodStart,
        current_period_end: periodEnd
      });
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 250,
        sourceProvider: 'google_play',
        sourceType: 'subscription',
        sourceId: 'google_play:production:subscription_concurrent_summary:period_1',
        periodStart,
        periodEnd,
        expiresAt: null,
        usePeriodEndAsExpiry: false,
        metadata: { includedCreditRollover: true, includedCreditRolloverPolicyVersion: 1 }
      });

      const summaries = await Promise.all(
        Array.from({ length: 4 }, () => dao.summary('example_notes', 'user_1', 'ai_credits'))
      );
      const countRow = await db('billing_usage_period_balances')
        .where({
          product_code: 'example_notes',
          billing_account_id: billingAccountId,
          meter_code: 'ai_credits'
        })
        .count<{ count: number }[]>({ count: '*' })
        .first();

      expect(summaries).to.have.length(4);
      expect(
        summaries.every((summary) => Number((summary.balance as { remaining: number }).remaining) === 250)
      ).to.equal(true);
      expect(Number(countRow?.count ?? 0)).to.equal(1);
    });
  });

  describe('commit', () => {
    it('returns the same balance it persists without recalculating after commit', async () => {
      await dao.grantCredits({ productCode: 'example_notes', billingAccountId, meterCode: 'ai_credits', grantType: 'purchased_topup', amount: 100 });
      const reserved = await dao.reserve({ productCode: 'example_notes', billingAccountId, accountId: 'user_1', externalAccountId: 'user_1', meterCode: 'ai_credits', featureKey: 'ai.chat', quantity: 10, idempotencyKey: 'balance-once', expiresAt: new Date(Date.now() + 60000) });
      const aggregates: string[] = [];
      db.on('query', (query: { sql: string }) => {
        if (/sum\(/i.test(query.sql) && query.sql.includes('billing_usage_events')) aggregates.push(query.sql);
      });
      const result = await dao.commit({ productCode: 'example_notes', reservationId: String(reserved.reservation_id), actualQuantity: 7 });
      expect(result.remainingQuantity).to.equal(93);
      const persisted = await db('billing_usage_period_balances').where({ billing_account_id: billingAccountId }).first();
      expect(Number(persisted.remaining)).to.equal(result.remainingQuantity);
      expect(Number(persisted.used)).to.equal(7);
      expect(Number(persisted.reserved)).to.equal(0);
      expect(aggregates).to.have.length(1);
    });
  });

  describe('revokeUnspentBySource', () => {
    it('stores one credit grant for duplicate Google Play fulfillment attempts', async () => {
      const input = {
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'purchased_topup' as const,
        amount: 500,
        sourceProvider: 'google_play' as const,
        sourceType: 'purchase',
        sourceId: `google_play:${'b'.repeat(64)}`
      };

      const first = await dao.grantCredits(input);
      const replay = await dao.grantCredits(input);
      const countRow = await db('billing_credit_grants').count<{ count: number }[]>({ count: '*' }).first();

      expect(replay.id).to.equal(first.id);
      expect(Number(countRow?.count ?? 0)).to.equal(1);
    });

    it('revokes only the unspent remainder and reports already consumed credits for review', async () => {
      await dao.grantCredits({
        productCode: 'example_notes',
        billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'purchased_topup',
        amount: 500,
        sourceProvider: 'google_play',
        sourceType: 'purchase',
        sourceId: `google_play:${'a'.repeat(64)}`
      });
      await db('billing_credit_grants').update({ remaining_amount: 200 });

      const result = await dao.revokeUnspentBySource({
        productCode: 'example_notes',
        billingAccountId,
        sourceProvider: 'google_play',
        sourceType: 'purchase',
        sourceId: `google_play:${'a'.repeat(64)}`,
        reason: 'voided purchase'
      });
      const [grant] = await db('billing_credit_grants').select('status', 'remaining_amount');
      const replay = await dao.revokeUnspentBySource({
        productCode: 'example_notes',
        billingAccountId,
        sourceProvider: 'google_play',
        sourceType: 'purchase',
        sourceId: `google_play:${'a'.repeat(64)}`,
        reason: 'voided purchase replay'
      });

      expect(result).to.include({ revokedAmount: 200, consumedAmount: 300, alreadyRevoked: false });
      expect(replay).to.include({ revokedAmount: 200, consumedAmount: 300, alreadyRevoked: true });
      expect(grant).to.include({ status: 'revoked', remaining_amount: 0 });
      expect(await dao.available('example_notes', billingAccountId, 'ai_credits')).to.equal(0);
    });
  });
});
