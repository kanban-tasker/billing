import { createHash } from 'node:crypto';
import { expect } from 'chai';
import type { Knex } from 'knex';
import type { Claim } from '../../src/modules/apple/domain/AppleRecoveryRepository.js';
import { lockAppleRecoveryChain } from '../../src/modules/apple/infrastructure/persistence/AppleRecoveryLock.js';
import { periodTestPermission } from '../../src/modules/apple/infrastructure/persistence/ApplePeriodTestPermission.js';
import { ReviewAccessDao } from '../../src/modules/review-access/infrastructure/persistence/ReviewAccessDao.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

const claim: Claim = { productCode: 'notes', source: 101, destination: 101, environment: 'sandbox', chainId: 'original' };
const owner = { product_code: 'notes', billing_account_id: 101 };
const scope = { provider: 'apple', provider_environment: 'sandbox' };
const rights = { ...scope, provider_product_id: 'notes.monthly', purchase_kind: 'subscription' };
const authTable = 'billing_test_purchase_authorizations';
const usageTable = 'billing_test_purchase_consumptions';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const ordinary = {
  productCode: 'notes', billingAccountId: 101, provider: 'apple', providerEnvironment: 'sandbox',
  providerProductId: 'notes.monthly', purchaseKind: 'subscription', providerTransactionKey: digest('apple:sandbox:original')
} as const;

async function fixture(db: Knex) {
  const now = Date.now();
  await db('billing_products').insert({ product_code: 'notes', name: 'Notes', default_provider: 'apple' });
  await db('billing_accounts').insert([101, 102].map(id => ({
    product_code: 'notes', id, external_account_id: String(id), external_account_type: 'user'
  })));
  await db('billing_subscriptions').insert({ ...owner, ...scope, provider_subscription_id: claim.chainId,
    id: 22, plan_code: 'monthly', status: 'canceled', current_period_end: new Date(now - 900_000) });
  const period = { transaction: 'expired', product: 'notes.monthly', start: now - 900_000, end: now - 600_000 };
  const permission = { ...owner, ...rights, status: 'active', max_distinct_transactions: 1, created_by_subject: 'operator',
    batch_id: 'review', reason_code: 'apple_missed_' + period.start, created_at: new Date(now - 400_000),
    valid_from: new Date(now - 350_000), expires_at: new Date(now + 600_000) };
  const issue = (id: number, changes: Record<string, unknown> = {}) =>
    db(authTable).insert({ ...permission, id, idempotency_key: 'permission-' + id, ...changes });
  const attempt = (connection: Knex, consume: boolean, subject = claim, target = period) => connection.transaction(async trx => {
    if (consume) {
      await lockAppleRecoveryChain(trx, subject);
      await trx('billing_accounts').where({ id: subject.destination }).forUpdate().first();
    }
    return periodTestPermission(trx, subject, target, consume);
  });
  return { now, period, permission, issue, attempt };
}

for (const driver of ['sqlite', 'pg'] as const) {
  (driver === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)(
    'Apple reviewed Sandbox period permission on ' + driver, function () {
      this.timeout(30_000);
      it('requires one live, non-backdated, single-use permission for the exact expired period and owner', async () => {
        const { first: db, cleanup } = await disposableDatabase(driver, process.env.INTEGRITY_DATABASE_URL);
        try {
          const { now, period, issue, attempt } = await fixture(db);
          await issue(1);
          for (const changes of [
            { provider: 'google_play' }, { provider_environment: 'test' }, { provider_product_id: 'other' },
            { purchase_kind: 'consumable' }, { product_code: 'other' }, { billing_account_id: 102 },
            { reason_code: 'store_review' }, { reason_code: 'apple_missed_' + (period.start + 1) },
            { max_distinct_transactions: 2 }, { status: 'revoked' }, { revoked_at: new Date(now) },
            { created_at: new Date(period.end) }, { valid_from: new Date(now - 410_000) },
            { valid_from: new Date(now + 60_000) }, { expires_at: new Date(now - 1) },
            { expires_at: new Date(now + period.end - period.start) }
          ]) {
            await db(authTable).where({ id: 1 }).del();
            await issue(1, changes);
            expect(await attempt(db, true), JSON.stringify(changes)).equal(undefined);
          }
          await db(authTable).where({ id: 1 }).del();
          await issue(1);
          for (const subject of [
            { ...claim, environment: 'production' as const }, { ...claim, source: 102 }, { ...claim, chainId: 'other' }
          ]) expect(await attempt(db, true, subject)).equal(undefined);
          expect(await attempt(db, true, claim, { ...period, end: now + 5_000 })).equal(undefined);
          expect(await attempt(db, true, claim, { ...period, transaction: claim.chainId })).equal(undefined);
          await issue(2);
          expect(await attempt(db, true)).equal(undefined);
          const dao = new ReviewAccessDao(db);
          const revoke = (id: number) => dao.revokeTestPurchaseAuthorization({
            id, expectedVersion: 1, actorSubject: 'operator', reasonCode: 'review_closed'
          });
          await revoke(2);
          expect(await attempt(db, false)).to.have.property('consumptionId', null);
          await revoke(1);
          expect(await attempt(db, true)).equal(undefined);
          expect(await db(usageTable)).length(0);
        } finally { await cleanup(); }
      });

      it('keeps the permission separate from ordinary claims and consumes once with rollback and replay protection', async () => {
        const { first: db, second, cleanup } = await disposableDatabase(driver, process.env.INTEGRITY_DATABASE_URL);
        try {
          const { now, period, permission, issue, attempt } = await fixture(db);
          const dao = new ReviewAccessDao(db);
          await issue(1);
          expect((await dao.authorizeAndRecordTestPurchase(ordinary)).authorized).equal(false);
          expect(await attempt(db, false)).deep.equal({ expiresAt: permission.expires_at, consumptionId: null });
          expect(await db(usageTable)).length(0);
          const failure = new Error('Settlement aborted');
          const result = await db.transaction(async trx => {
            expect(await attempt(trx, true)).to.have.property('consumptionId').that.is.a('number');
            throw failure;
          }).catch(error => error);
          expect(result).equal(failure);
          expect(await db(usageTable)).length(0);
          const results = await Promise.all([attempt(db, true), attempt(second, true)]);
          expect(results.filter(Boolean)).length(1);
          expect(await attempt(db, false)).equal(undefined);
          expect(await attempt(db, true, claim, { ...period, transaction: 'another' })).equal(undefined);
          const [usage] = await db(usageTable);
          expect(usage.provider_transaction_key).to.match(/^apple:missed:v1:[a-f0-9]{64}$/);
          expect(Number(usage.subscription_id)).equal(22);
          expect(Number(usage.authorization_id)).equal(1);
          expect(Number((await dao.listTestPurchaseAuthorizations('notes', 101))[0]!.consumed_distinct_transactions)).equal(1);
          const reserved = { ...ordinary, providerTransactionKey: String(usage.provider_transaction_key) };
          expect((await dao.authorizeAndRecordTestPurchase(reserved)).authorized).equal(false);
          expect(await dao.finalizeTestPurchaseConsumption({ ...reserved, consumptionId: Number(usage.id),
            fulfillment: { kind: 'subscription', internalId: 22, providerResourceId: claim.chainId } })).equal('conflict');
          await db(authTable).where({ id: 1 }).update({ expires_at: new Date(now - 1) });
          await issue(2);
          expect(await attempt(db, true)).equal(undefined);
          expect(await db(usageTable)).length(1);
        } finally { await cleanup(); }
      });

      it('keeps the original chain, replacement purchase and next renewal independent of a reviewed period', async () => {
        const { first: db, cleanup } = await disposableDatabase(driver, process.env.INTEGRITY_DATABASE_URL);
        try {
          const { now, issue, attempt } = await fixture(db);
          await issue(1, { reason_code: 'test', created_at: new Date(now - 1_500_000),
            valid_from: new Date(now - 1_300_000), expires_at: new Date(now - 900_000) });
          await db(usageTable).insert({ ...rights, billing_account_id: 101, authorization_id: 1,
            subscription_id: 22, provider_transaction_key: ordinary.providerTransactionKey });
          await issue(2);
          const dao = new ReviewAccessDao(db);
          const purchase = { ...ordinary, appleSandboxPeriod: {
            start: now - 150_000, end: now + 150_000, transactionKey: digest('purchase'), renewal: false, canStartNewPurchase: true
          }};
          expect((await dao.authorizeAndRecordTestPurchase(purchase)).authorized).equal(false);
          await issue(3, { reason_code: 'test' });
          const replacement = await dao.authorizeAndRecordTestPurchase(purchase);
          expect(replacement).include({ authorized: true, authorizationId: 3 });
          expect(replacement.replacementTransactionKey).to.include(':purchase:');
          expect(await attempt(db, true)).to.have.property('consumptionId').that.is.a('number');
          const renewal = { ...ordinary, appleSandboxPeriod: { start: now - 1_000, end: now + 299_000,
            transactionKey: digest('renewal'), renewal: true, canStartNewPurchase: false }};
          expect(await dao.authorizeAndRecordTestPurchase(renewal)).include({
            authorized: true, consumptionId: replacement.consumptionId, replacementTransactionKey: replacement.replacementTransactionKey
          });
          expect(await db(usageTable).orderBy('id').pluck('authorization_id')).deep.equal([1, 3, 2]);
        } finally { await cleanup(); }
      });
    });
}
