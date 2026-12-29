import { createGooglePlayLedgerFixture } from '../../../../../fixtures/google-play-ledger.js';
import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { GooglePlayPurchaseTokenDao } from '../../../../../../src/modules/google-play/infrastructure/persistence/GooglePlayPurchaseTokenDao.js';
describe('GooglePlayPurchaseTokenDao', () => {
  let db: Knex;
  let schema: string | undefined;
  beforeEach(async () => {
    schema = undefined;
    const pgUrl = process.env.TEST_POSTGRES_URL;
    if (pgUrl) {
      const url = new URL(pgUrl);
      if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/billing_security') {
        throw new Error('Disposable local PostgreSQL only.');
      }
      schema = `google_reconciliation_${randomUUID().replaceAll('-', '')}`;
      db = knex({ client: 'pg', connection: pgUrl, searchPath: [schema], pool: { min: 0, max: 2 } });
      await db.schema.createSchema(schema);
    } else {
      db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    }
    await db.schema.createTable('billing_google_play_purchase_tokens', (table) => {
      table.integer('id').unique();
      table.string('product_type');
      table.string('purchase_state');
      table.string('reported_state');
      table.string('raw_provider_status');
      table.integer('billing_account_id').defaultTo(1);
      table.string('product_code').defaultTo('fixture');
      table.string('provider_environment').defaultTo('test');
      table.string('fulfillment_status');
      table.string('reconciliation_status');
      table.string('reconciliation_error_code');
      table.timestamp('next_reconciliation_at');
      table.timestamp('last_verified_at');
      table.timestamp('expiry_time');
      table.timestamp('voided_at');
      table.string('operation_lock_id');
      table.timestamp('operation_locked_until');
      table.string('purchase_token_hash').primary();
      table.string('latest_order_id_hash');
      table.string('finalization_status');
      table.integer('finalization_attempts').defaultTo(0);
      table.string('finalization_error_code');
      table.string('acknowledgement_state');
      table.string('consumption_state');
      table.timestamp('updated_at');
    });
    await createGooglePlayLedgerFixture(db);
    await db.schema.createTable('billing_subscriptions', table => {
      table.integer('billing_account_id');
      table.string('product_code');
      table.string('provider_environment');
      table.string('provider');
      table.string('provider_subscription_id');
      table.text('metadata_json');
      table.string('status');
      table.string('raw_provider_status');
      table.timestamp('current_period_end');
      table.timestamp('updated_at');
    });
  });
  afterEach(async () => {
    try { if (schema) await db.schema.dropSchemaIfExists(schema, true); }
    finally { await db.destroy(); }
  });

  describe('listForReconciliation', () => {
    async function appliedSubscription(hash: string, overrides: Record<string, unknown> = {}) {
      await db('billing_subscriptions').insert({
        billing_account_id: 1, product_code: 'fixture', provider_environment: 'test',
        provider: 'google_play', provider_subscription_id: hash, status: 'canceled',
        raw_provider_status: 'SUBSCRIPTION_STATE_EXPIRED',
        current_period_end: new Date('2026-08-22T12:00:00Z'), updated_at: new Date('2026-10-28T21:00:00Z'),
        ...overrides
      });
    }

    it('retires only a verified and consumed pack with matching purchase and credit ownership', async () => {
      const now = new Date();
      const eligible = () => new GooglePlayPurchaseTokenDao(db).listForReconciliation(1, now);
      await db('billing_google_play_purchase_tokens').insert({
        id: 1, purchase_token_hash: 'pack', product_type: 'one_time', purchase_state: 'active',
        reconciliation_status: 'eligible', finalization_status: 'completed', fulfillment_status: 'completed',
        consumption_state: 'completed', last_verified_at: now, reported_state: 'reported'
      });
      const scope = { billing_account_id: 1, product_code: 'fixture' };
      await db('billing_purchases').insert({ ...scope, provider: 'google_play', provider_environment: 'test',
        provider_checkout_session_id: 'pack', status: 'completed' });
      expect(await eligible()).to.have.length(1);
      await db('billing_credit_grants').insert({ ...scope, source_id: 'google_play:production:pack',
        source_provider: 'google_play', grant_type: 'purchased_topup', source_type: 'purchase', original_amount: 500 });
      expect(await eligible()).to.have.length(1);
      await db('billing_credit_grants').update({ source_id: 'google_play:test:pack', billing_account_id: 2 });
      expect(await eligible()).to.have.length(1);
      await db('billing_credit_grants').update({ billing_account_id: 1 });
      expect(await eligible()).to.have.length(0);
      await db('billing_google_play_purchase_tokens').update({ reconciliation_status: 'retry_wait', next_reconciliation_at: new Date(1) });
      expect(await eligible()).to.have.length(1);
      await db('billing_google_play_purchase_tokens').update({ reconciliation_status: 'eligible', consumption_state: 'pending' });
      expect(await eligible()).to.have.length(1);
    });

    it('excludes only completed, authoritatively expired subscriptions beyond the query window', async () => {
      const cutoff = new Date('2026-08-29T21:00:00Z');
      const expired = new Date(cutoff.getTime() - 1);
      const base = {
        product_type: 'subscription', purchase_state: 'expired',
        raw_provider_status: 'SUBSCRIPTION_STATE_EXPIRED',
        fulfillment_status: 'completed', finalization_status: 'completed',
        reconciliation_status: 'eligible', expiry_time: expired,
        last_verified_at: cutoff
      };
      const variants = [
        {},
        { reconciliation_status: 'retry_wait', next_reconciliation_at: expired },
        { expiry_time: cutoff },
        { purchase_state: 'active' },
        { expiry_time: null },
        { last_verified_at: null },
        { last_verified_at: new Date(expired.getTime() - 1) },
        { fulfillment_status: 'pending' },
        { finalization_status: 'failed' },
        { product_type: 'one_time' },
        { product_type: null },
        { purchase_state: null },
        { fulfillment_status: null },
        { finalization_status: null },
        { finalization_status: 'not_required' },
        { raw_provider_status: null },
        { raw_provider_status: 'SUBSCRIPTION_STATE_UNSPECIFIED' },
        { raw_provider_status: 'NEW_UNKNOWN_PROVIDER_STATE' }
      ];
      for (const [index, variant] of variants.entries()) {
        await db('billing_google_play_purchase_tokens').insert({
          ...base, ...variant, id: index + 1, purchase_token_hash: `fixture-${index}`
        });
        await appliedSubscription(`fixture-${index}`);
      }
      const before = await db('billing_google_play_purchase_tokens').orderBy('id');
      const records = await new GooglePlayPurchaseTokenDao(db).listForReconciliation(100, cutoff);
      expect(records.map(row => row.id).sort((a, b) => Number(a) - Number(b)))
        .to.deep.equal([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 18]);
      expect(await db('billing_google_play_purchase_tokens').orderBy('id')).to.deep.equal(before);
    });

    it('skips a due retry only when the ledger confirms the same expired, voided subscription', async () => {
      const expiry = new Date('2026-08-22T12:00:00Z');
      const verified = new Date('2026-10-22T12:00:00Z');
      const cutoff = new Date('2026-08-29T12:00:00Z');
      const voidedStatus = 'SUBSCRIPTION_STATE_EXPIRED:VOIDED_ORDER';
      const cases: Array<{
        hash: string;
        token?: Record<string, unknown>;
        ledger?: Record<string, unknown> | null;
        shouldCheck: boolean;
      }> = [
        { hash: 'settled-retry', shouldCheck: false },
        { hash: 'settled-routine', token: { reconciliation_status: 'eligible', reconciliation_error_code: null }, shouldCheck: false },
        { hash: 'other-retry', token: { reconciliation_error_code: 'google_play_reconciliation_failed' }, shouldCheck: true },
        { hash: 'active-ledger', ledger: { status: 'active' }, shouldCheck: true },
        { hash: 'active-token', token: { purchase_state: 'active' }, shouldCheck: true },
        { hash: 'active-order-void', token: { raw_provider_status: 'SUBSCRIPTION_STATE_ACTIVE:VOIDED_ORDER' },
          ledger: { raw_provider_status: 'SUBSCRIPTION_STATE_ACTIVE:VOIDED_ORDER' }, shouldCheck: true },
        { hash: 'missing-void', token: { voided_at: null }, shouldCheck: true },
        { hash: 'later-void', token: { voided_at: new Date(verified.getTime() + 1) }, shouldCheck: true },
        { hash: 'inside-query-window', token: { expiry_time: cutoff }, ledger: { current_period_end: cutoff }, shouldCheck: true },
        { hash: 'missing-ledger', ledger: null, shouldCheck: true },
        { hash: 'plain-expiration', ledger: { raw_provider_status: 'SUBSCRIPTION_STATE_EXPIRED' }, shouldCheck: true },
        { hash: 'other-account', ledger: { billing_account_id: 2 }, shouldCheck: true },
        { hash: 'other-product', ledger: { product_code: 'other' }, shouldCheck: true },
        { hash: 'other-environment', ledger: { provider_environment: 'production' }, shouldCheck: true },
        { hash: 'other-token', ledger: { provider_subscription_id: 'another-order' }, shouldCheck: true },
        { hash: 'different-renewal', ledger: { metadata_json: JSON.stringify({ currentPeriodKey: 'previous-order' }) }, shouldCheck: true },
        { hash: 'unknown-renewal', ledger: { metadata_json: '{}' }, shouldCheck: true },
        { hash: 'unknown-voided-order', token: { latest_order_id_hash: null }, shouldCheck: true },
        { hash: 'other-provider', ledger: { provider: 'stripe' }, shouldCheck: true },
        { hash: 'stale-ledger', ledger: { updated_at: new Date(verified.getTime() - 1) }, shouldCheck: true },
        { hash: 'later-end', ledger: { current_period_end: new Date(expiry.getTime() + 1) }, shouldCheck: true },
        { hash: 'earlier-end', ledger: { current_period_end: new Date(expiry.getTime() - 1) }, shouldCheck: true }
      ];
      for (const [index, scenario] of cases.entries()) {
        await db('billing_google_play_purchase_tokens').insert({
          id: index + 1, purchase_token_hash: scenario.hash, product_type: 'subscription', latest_order_id_hash: 'voided-order',
          purchase_state: 'revoked', raw_provider_status: voidedStatus, voided_at: expiry,
          expiry_time: expiry, last_verified_at: verified, fulfillment_status: 'completed',
          finalization_status: 'not_required', reconciliation_status: 'retry_wait',
          reconciliation_error_code: 'purchase_not_found', next_reconciliation_at: new Date(1),
          ...scenario.token
        });
        if (scenario.ledger !== null) {
          await appliedSubscription(scenario.hash, {
            raw_provider_status: voidedStatus, current_period_end: expiry, updated_at: verified,
            metadata_json: JSON.stringify({ currentPeriodKey: 'voided-order' }), ...scenario.ledger
          });
        }
      }
      const selected = await new GooglePlayPurchaseTokenDao(db).listForReconciliation(cases.length, cutoff);
      expect(selected.map(row => row.purchase_token_hash)).to.have.members(
        cases.filter(scenario => scenario.shouldCheck).map(scenario => scenario.hash)
      );
    });

    it('filters old terminal records before the batch limit and preserves quarantine and retry gates', async () => {
      const cutoff = new Date('2026-08-29T21:00:00Z');
      const base = {
        product_type: 'subscription', purchase_state: 'expired',
        raw_provider_status: 'SUBSCRIPTION_STATE_EXPIRED',
        fulfillment_status: 'completed', finalization_status: 'completed',
        expiry_time: new Date('2026-08-22T12:00:00Z'),
        last_verified_at: new Date('2026-08-23T12:00:00Z'), reconciliation_status: 'eligible'
      };
      const rows = [
        {}, {},
        { purchase_state: 'active' },
        { purchase_state: 'active', reconciliation_status: 'quarantined' },
        { purchase_state: 'active', reconciliation_status: 'retry_wait', next_reconciliation_at: new Date('2100-01-01') },
        { purchase_state: 'active', reconciliation_status: 'retry_wait', next_reconciliation_at: new Date('2020-01-01') }
      ];
      for (const [index, row] of rows.entries()) {
        await db('billing_google_play_purchase_tokens').insert({
          ...base, ...row, id: index + 1, purchase_token_hash: `fixture-${index}`
        });
        await appliedSubscription(`fixture-${index}`);
      }
      const records = await new GooglePlayPurchaseTokenDao(db).listForReconciliation(2, cutoff);
      expect(records.map(row => row.id).sort()).to.deep.equal([3, 6]);
    });

    it('retains an expiration retry after verification until the latest lifecycle was durably applied', async () => {
      await db('billing_google_play_purchase_tokens').insert({
        id: 1, purchase_token_hash: 'unfinished', product_type: 'subscription',
        purchase_state: 'expired', raw_provider_status: 'SUBSCRIPTION_STATE_EXPIRED',
        fulfillment_status: 'completed', finalization_status: 'completed',
        reconciliation_status: 'retry_wait', next_reconciliation_at: new Date('2026-08-23'),
        expiry_time: new Date('2026-08-22T12:00:00Z'), last_verified_at: new Date('2026-08-23T12:00:00Z')
      });
      const select = () => new GooglePlayPurchaseTokenDao(db).listForReconciliation(10, new Date('2026-08-29'));
      expect(await select()).to.have.length(1);
      await appliedSubscription('unfinished', { status: 'active' });
      expect(await select()).to.have.length(1);
      await db('billing_subscriptions').update({ status: 'canceled', updated_at: new Date('2026-08-22') });
      expect(await select()).to.have.length(1);
      await db('billing_subscriptions').update({ updated_at: new Date('2026-08-24'), provider_environment: 'production' });
      expect(await select()).to.have.length(1);
      await db('billing_subscriptions').update({ provider_environment: 'test' });
      expect(await select()).to.have.length(0);
    });

    it('compares database text and epoch timestamps chronologically on SQLite', async function () {
      if (schema) this.skip();
      const base = {
        product_type: 'subscription', purchase_state: 'expired', raw_provider_status: 'SUBSCRIPTION_STATE_EXPIRED',
        fulfillment_status: 'completed', finalization_status: 'completed', reconciliation_status: 'eligible'
      };
      await db('billing_google_play_purchase_tokens').insert([
        { ...base, id: 1, purchase_token_hash: 'mixed-before', expiry_time: new Date('2026-08-22'), last_verified_at: '2026-08-21 12:00:00' },
        { ...base, id: 2, purchase_token_hash: 'mixed-after', expiry_time: new Date('2026-08-22'), last_verified_at: '2026-08-23 12:00:00' },
        { ...base, id: 3, purchase_token_hash: 'text-expiry', expiry_time: '2026-08-22 00:00:00', last_verified_at: new Date('2026-08-23') }
      ]);
      for (const hash of ['mixed-before', 'mixed-after', 'text-expiry']) await appliedSubscription(hash, {
        current_period_end: '2026-08-22 00:00:00', updated_at: '2026-10-28 21:00:00'
      });
      const result = await new GooglePlayPurchaseTokenDao(db).listForReconciliation(10, new Date('2026-08-29'));
      expect(result.map(row => row.id)).to.deep.equal([1]);
    });
  });
  it('keeps completed consumption terminal when an older request fails afterward', async () => {
    await db('billing_google_play_purchase_tokens').insert({
      purchase_token_hash: 'fixture',
      finalization_status: 'pending'
    });
    const dao = new GooglePlayPurchaseTokenDao(db);
    expect(
      await dao.updateFinalization({ purchaseTokenHash: 'fixture', status: 'completed', consumptionState: 'completed' })
    ).to.equal(1);
    expect(
      await dao.updateFinalization({ purchaseTokenHash: 'fixture', status: 'failed', errorCode: 'late_error' })
    ).to.equal(0);
    const row = await db('billing_google_play_purchase_tokens').first();
    expect(row.finalization_status).to.equal('completed');
    expect(row.finalization_error_code).to.equal(null);
  });
});
