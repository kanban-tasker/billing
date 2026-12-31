import { expect } from 'chai';
import { AccountDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDao.js';
import sinon from 'sinon';
import { EntitlementGrantDao } from '../../../../../../src/modules/entitlement-grants/infrastructure/persistence/EntitlementGrantDao.js';
import { UsageDao } from '../../../../../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { CheckoutSessionDao } from '../../../../../../src/modules/checkout/infrastructure/persistence/CheckoutSessionDao.js';
import knex, { type Knex } from 'knex';
import { createKnexConfig } from '../../../../../../src/db/knex.js';
import { PurchaseConsistencyDao } from '../../../../../../src/modules/purchases/infrastructure/persistence/PurchaseConsistencyDao.js';
import { PurchaseDao } from '../../../../../../src/modules/purchases/infrastructure/persistence/PurchaseDao.js';
import { PurchaseFulfillmentDao } from '../../../../../../src/modules/purchases/infrastructure/persistence/PurchaseFulfillmentDao.js';
import type { PurchaseFulfillmentInput } from '../../../../../../src/modules/purchases/domain/PurchaseFulfillment.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
describe('PurchaseFulfillmentDao', function () {
  this.timeout(30000);
  let db: Knex;
  let input: PurchaseFulfillmentInput;
  const pgUrl = process.env.TEST_POSTGRES_URL;
  beforeEach(async () => {
    if (pgUrl) {
      const url = new URL(pgUrl);
      if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/billing_security') throw new Error('Disposable PostgreSQL only.');
      db = knex({ ...createKnexConfig(), client: 'pg', connection: pgUrl, pool: { min: 0, max: 8 } });
      await db.migrate.rollback(undefined, true);
    } else {
      db = knex({ ...createKnexConfig(), client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    }
    await db.migrate.latest();
    await db('billing_products').insert({ product_code: 'audit', name: 'Audit' });
    await db('billing_plans').insert({ product_code: 'audit', plan_code: 'pack', display_name: 'Pack', billing_interval: 'one_time', purchase_entitlement_policy: 'revoke_on_full_refund' });
    await db('billing_accounts').insert({ id: 1, product_code: 'audit', external_account_id: 'disposable-1', external_account_type: 'user' });
    await db('billing_checkout_sessions').insert({ id: 1, checkout_request_id: 'audit-checkout-request', request_hash: 'audit-hash', provider_idempotency_key: 'audit-provider-key', billing_account_id: 1, product_code: 'audit', plan_code: 'pack', provider: 'stripe', provider_session_id: 'cs_test_audit', checkout_mode: 'payment', status: 'created' });
    input = {
      checkoutId: 1, purchase: { billingAccountId: 1, productCode: 'audit', planCode: 'pack', provider: 'stripe', providerEnvironment: 'default', providerCheckoutSessionId: 'cs_test_audit', providerPaymentIntentId: 'pi_audit', providerChargeId: 'ch_audit', status: 'completed', amount: 500, currency: 'usd' },
      entitlements: [{ featureKey: 'themes', value: { type: 'boolean', value: true } }] as PurchaseFulfillmentInput['entitlements'],
      credit: { productCode: 'audit', billingAccountId: 1, meterCode: 'ai_credits', grantType: 'purchased_topup', sourceProvider: 'stripe', sourceType: 'purchase', sourceId: 'stripe:default:ch_audit', amount: 500 }, payment: {}
    };
  });
  afterEach(async () => { sinon.restore(); await db?.destroy(); });
  it('invalidates old checkout ownership when a deleted account is recreated', async () => {
    await db('billing_accounts').where({ id: 1 }).update({ deleted_at: new Date() });
    await new AccountDao(db).upsert({ productCode: 'audit', accountId: 'disposable-1', accountType: 'user' });
    expect((await db('billing_checkout_sessions').where({ id: 1 }).first()).status).to.equal('account_deleted');
    try { await fulfill(); expect.fail('Old checkout must remain invalid'); }
    catch (error) { expect((error as Error).message).to.contain('Checkout ownership'); }
    expect(await db('billing_purchases')).to.have.length(0);
    expect(await db('billing_credit_grants')).to.have.length(0);
  });
  const fulfill = () => new PurchaseFulfillmentDao(db).fulfill(input, async () => null);
  const refund = (amount = 500) => new PurchaseDao(db).applyLifecycleEvent({
    provider: input.purchase.provider, providerObjectId: 're_audit', providerChargeId: 'ch_audit',
    lifecycleType: 'refund', eventType: 'refund.updated', status: 'succeeded', amount
  });
  async function assertRevoked() {
    expect((await db('billing_purchases').first()).status).to.equal('refunded');
    expect((await db('billing_entitlement_grants').first()).status).to.equal('revoked');
  }

  describe('fulfill', () => {
    it('distinguishes policy violations from permitted retained entitlements in the read-only report', async () => {
      await fulfill(); await refund(100);
      const report = new PurchaseConsistencyDao(db);
      expect((await report.report())[0]?.classification).to.equal('retained_by_partial_refund_policy');
      await db('billing_plans').update({purchase_entitlement_policy:'manual_review'});
      await refund(500);
      expect((await report.report())[0]?.classification).to.equal('retained_for_manual_review');
      await db('billing_plans').update({purchase_entitlement_policy:'revoke_on_full_refund'});
      expect((await report.report())[0]?.classification).to.equal('policy_violation');
      expect((await db('billing_entitlement_grants').first()).status).to.equal('active');
    });
    it('recovers legacy pending purchases without replacing grants', async () => {
      await new PurchaseDao(db).upsertCompleted({ ...input.purchase, status: 'pending' });
      expect((await fulfill()).fulfilled).to.equal(true);
      expect(await db('billing_purchases')).to.have.length(1);
      expect(await db('billing_entitlement_grants')).to.have.length(1);
    });
    it('advances a partial refund to full from the current payment snapshot', async () => {
      await fulfill(); await refund(100);
      input.payment = { fullyRefunded: true, refundedAmount: 500 };
      expect((await fulfill()).fulfilled).to.equal(false);
      await assertRevoked();
      expect(Number((await db('billing_credit_grants').first()).remaining_amount)).to.equal(0);
    });
    for (const provider of ['apple', 'google_play'] as const) {
      it(provider + ' rolls back native fulfillment and safely recovers/replays a refund', async () => {
        input.checkoutId = null;
        input.purchase.provider = provider;
        try {
          await new PurchaseFulfillmentDao(db).fulfill(input, async () => { throw new Error('native outbox failure'); });
          expect.fail('failure expected');
        } catch (error) { expect((error as Error).message).to.equal('native outbox failure'); }
        expect(await db('billing_purchases')).to.have.length(0);
        expect(await db('billing_credit_grants')).to.have.length(0);
        await fulfill();
        await refund();
        expect((await fulfill()).fulfilled).to.equal(false);
        await assertRevoked();
      });
      it(provider + ' serializes duplicate native fulfillments on PostgreSQL', async function () {
        if (!pgUrl) this.skip();
        input.checkoutId = null;
        input.purchase.provider = provider;
        await Promise.all([fulfill(), fulfill()]);
        expect(await db('billing_purchases')).to.have.length(1);
        expect(await db('billing_credit_grants')).to.have.length(1);
      });
    }
    for (const policy of ['keep', 'manual_review'] as const) {
      it('retains ' + policy + ' credits, including after a later catalog change and refund replay', async () => {
        await db('billing_plans').update({ purchase_entitlement_policy: policy });
        await fulfill();
        await refund();
        const grant = await db('billing_credit_grants').first();
        expect(Number(grant.remaining_amount)).to.equal(500);
        await db('billing_plans').update({ purchase_entitlement_policy: 'revoke_on_full_refund' });
        await refund();
        expect(await db('billing_credit_grants').first()).to.deep.equal(grant);
      });
    }
    it('revokes only unused Stripe credits and cannot commit a reservation after the full refund', async () => {
      await fulfill();
      const usage = new UsageDao(db);
      const reserve = (key: string) => usage.reserve({
        productCode: 'audit', billingAccountId: 1, externalAccountId: 'disposable-1', accountId: 'disposable-1',
        meterCode: 'ai_credits', featureKey: 'test', quantity: 50, idempotencyKey: key,
        expiresAt: new Date(Date.now() + 300000)
      });
      const commit = (id: string) => usage.commit({ productCode: 'audit', reservationId: id });
      const paid = await reserve('spent');
      await commit(String(paid.reservation_id));
      const pending = await reserve('pending');
      await refund(100);
      expect(await usage.available('audit', 1, 'ai_credits')).to.equal(400);
      await refund();
      const grant = await db('billing_credit_grants').first();
      expect(Number(grant.remaining_amount)).to.equal(0);
      const metadata = typeof grant.metadata_json === 'string' ? JSON.parse(grant.metadata_json) : grant.metadata_json;
      expect(metadata).to.include({ revokedAmount: 450, consumedAmount: 50 });
      const error = await commit(String(pending.reservation_id)).catch(reason => reason);
      expect(error.message).to.include('Insufficient');
      await usage.release({ productCode: 'audit', reservationId: String(pending.reservation_id) });
      expect(await usage.available('audit', 1, 'ai_credits')).to.equal(0);
      expect(await db('billing_usage_events')).to.have.length(1);
    });

    it('still matches a session-attributed legacy credit when a refund supplies its charge', async () => {
      input.purchase.providerChargeId = null;
      input.credit!.sourceId = 'stripe:default:cs_test_audit';
      await fulfill();
      await new PurchaseDao(db).applyLifecycleEvent({
        provider: 'stripe', providerObjectId: 're_audit', providerPaymentIntentId: 'pi_audit', providerChargeId: 'ch_audit',
        lifecycleType: 'refund', eventType: 'refund.updated', status: 'succeeded', amount: 500
      });
      expect(Number((await db('billing_credit_grants').first()).remaining_amount)).to.equal(0);
    });

    it('does not revoke credits whose purchase identity cannot be confirmed', async () => {
      await fulfill();
      await db('billing_credit_grants').update({ metadata_json: JSON.stringify({ purchaseId: 999 }) });
      await refund();
      expect(Number((await db('billing_credit_grants').first()).remaining_amount)).to.equal(500);
    });

    it('rolls the entire refund back if revoking the purchased credits fails', async () => {
      await fulfill();
      const failure = sinon.stub(UsageDao.prototype, 'revokeUnspentBySource').rejects(new Error('credit write failed'));
      expect((await refund().catch(error => error)).message).to.equal('credit write failed');
      expect((await db('billing_purchases').first()).status).to.equal('completed');
      expect((await db('billing_entitlement_grants').first()).status).to.equal('active');
      expect(await db('billing_purchase_events')).to.have.length(0);
      failure.restore();
      await refund();
      await assertRevoked();
      expect(Number((await db('billing_credit_grants').first()).remaining_amount)).to.equal(0);
    });

    it('preserves a full refund and revocation through repeated finalization', async () => {
      await fulfill(); await refund();
      expect((await fulfill()).fulfilled).to.equal(false);
      await assertRevoked();
    });
    it('preserves manual-review decisions and full refund totals through stale provider events', async () => {
      await fulfill(); await refund();
      await db('billing_entitlement_grants').update({status:'manual_review',revocation_reason:'operator review'});
      await new PurchaseDao(db).applyLifecycleEvent({
        provider:'stripe',providerObjectId:'re_audit',providerChargeId:'ch_audit',
        lifecycleType:'refund',eventType:'refund.created',status:'pending',amount:100
      });
      expect((await fulfill()).fulfilled).to.equal(false);
      const purchase = await db('billing_purchases').first(), grant = await db('billing_entitlement_grants').first();
      expect(purchase.status).to.equal('refunded');
      expect(Number(purchase.refunded_amount)).to.equal(500);
      expect(grant.status).to.equal('manual_review');
      expect(grant.revocation_reason).to.equal('operator review');
    });
    it('does not duplicate grants or replenish spent credits', async () => {
      await fulfill();
      await db('billing_credit_grants').update({ remaining_amount: 125 });
      await fulfill();
      expect(await db('billing_entitlement_grants')).to.have.length(1);
      const credits = await db('billing_credit_grants');
      expect(credits).to.have.length(1);
      expect(Number(credits[0].remaining_amount)).to.equal(125);
      const events = await db('billing_account_timeline_events').pluck('event_type');
      expect(events).to.have.members(['stripe.checkout.finalized', 'credit_grant.purchased_topup']);
      const activities = await db('billing_activity_events');
      expect(activities).to.have.length(1);
      expect(activities[0]).to.include({ activity_type: 'credit_grant', event_type: 'credit_grant.purchased_topup' });
      expect(Number(activities[0].amount)).to.equal(500);
    });
    it('preserves partial-refund and manual-review retained grants without new fulfillment', async () => {
      await fulfill(); await refund(100);
      expect((await fulfill()).fulfilled).to.equal(false);
      expect((await db('billing_entitlement_grants').first()).status).to.equal('active');
      await db('billing_plans').update({ purchase_entitlement_policy: 'manual_review' });
      await refund(500); await fulfill();
      expect((await db('billing_entitlement_grants').first()).status).to.equal('active');
    });
    it('rejects a refunded or disputed provider snapshot before granting anything', async () => {
      input.payment = { fullyRefunded: true, refundedAmount: 500 };
      expect((await fulfill()).fulfilled).to.equal(false);
      expect(await db('billing_entitlement_grants')).to.have.length(0);
      expect(await db('billing_credit_grants')).to.have.length(0);
    });
    it('preserves manual-review grants and does not add new active features', async () => {
      await fulfill();
      await db('billing_entitlement_grants').update({ status: 'manual_review' });
      input.entitlements.push({ ...input.entitlements[0]!, featureKey: 'new_feature' });
      expect((await fulfill()).fulfilled).to.equal(false);
      expect(await db('billing_entitlement_grants')).to.have.length(1);
    });
    it('rolls back purchase, grants, credits and checkout when durable event creation fails; retry recovers', async () => {
      try { await new PurchaseFulfillmentDao(db).fulfill(input, async () => { throw new Error('injected outbox failure'); }); expect.fail(); }
      catch (error) { expect((error as Error).message).to.equal('injected outbox failure'); }
      for (const table of ['billing_purchases', 'billing_entitlement_grants', 'billing_credit_grants', 'billing_account_timeline_events', 'billing_activity_events']) expect(await db(table)).to.have.length(0);
      expect((await db('billing_checkout_sessions').first()).status).to.equal('created');
      expect((await fulfill()).fulfilled).to.equal(true);
    });
    it('recovers an interrupted legacy fulfillment with a completed purchase and missing grants', async () => {
      await new PurchaseDao(db).upsertCompleted(input.purchase);
      expect((await fulfill()).fulfilled).to.equal(true);
      expect(await db('billing_entitlement_grants')).to.have.length(1);
    });

    for (const step of ['entitlements', 'credits', 'checkout'] as const) {
      it('rolls back an injected failure after ' + step + ' persistence and recovers', async () => {
        if (step === 'entitlements') {
          const original = EntitlementGrantDao.prototype.replaceForPurchase;
          sinon.stub(EntitlementGrantDao.prototype, 'replaceForPurchase').callsFake(async function(this: EntitlementGrantDao, value) {
            await original.call(this, value); throw new Error('injected step failure');
          });
        } else if (step === 'credits') {
          const original = UsageDao.prototype.grantCredits;
          sinon.stub(UsageDao.prototype, 'grantCredits').callsFake(async function(this: UsageDao, value) {
            await original.call(this, value); throw new Error('injected step failure');
          });
        } else {
          const original = CheckoutSessionDao.prototype.markCompleted;
          sinon.stub(CheckoutSessionDao.prototype, 'markCompleted').callsFake(async function(this: CheckoutSessionDao, id) {
            await original.call(this, id); throw new Error('injected step failure');
          });
        }
        try { await fulfill(); expect.fail('expected injected failure'); }
        catch (error) { expect((error as Error).message).to.equal('injected step failure'); }
        for (const table of ['billing_purchases', 'billing_entitlement_grants', 'billing_credit_grants']) expect(await db(table)).to.have.length(0);
        expect((await db('billing_checkout_sessions').first()).status).to.equal('created');
        sinon.restore();
        expect((await fulfill()).fulfilled).to.equal(true);
      });
    }
    it('serializes duplicate finalizations on PostgreSQL', async function () {
      if (!pgUrl) this.skip();
      await Promise.all([fulfill(), fulfill(), fulfill()]);
      expect(await db('billing_purchases')).to.have.length(1);
      expect(await db('billing_credit_grants')).to.have.length(1);
    });
    for (const provider of ['stripe', 'apple', 'google_play'] as const) for (const refundFirst of [true, false]) {
      it(provider + ' serializes refund and finalization with refundFirst=' + refundFirst, async function () {
        if (!pgUrl) this.skip();
        input.purchase.provider = provider;
        if (provider !== 'stripe') input.checkoutId = null;
        await fulfill();
        const acquired = deferred(), waiting = deferred(), release = deferred();
        const original = PurchaseDao.prototype.lockAccount;
        let calls = 0;
        sinon.stub(PurchaseDao.prototype, 'lockAccount').callsFake(async function(this: PurchaseDao, id: number) {
          const position = ++calls;
          if (position === 2) waiting.resolve();
          await original.call(this, id);
          if (position === 1) { acquired.resolve(); await release.promise; }
        });
        const first = refundFirst ? refund() : fulfill();
        await acquired.promise;
        const second = refundFirst ? fulfill() : refund();
        await waiting.promise;
        release.resolve();
        await Promise.all([first, second]);
        await assertRevoked();
      });
    }
  });
});
