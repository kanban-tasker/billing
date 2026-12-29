import { createHash, randomUUID } from 'node:crypto';
import { expect } from 'chai';
import sinon from 'sinon';
import { createContainer } from '../../src/di/inversify.config.js';
import { TYPES } from '../../src/di/types.js';
import type { AppleTransactionService } from '../../src/modules/apple/application/AppleTransactionService.js';
import { UsageDao } from '../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

for (const driver of ['sqlite', 'pg'] as const) {
  (driver === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)(
    'Apple Sandbox repeat purchases on ' + driver, function () {
      this.timeout(30_000);
      for (const scenario of ['renew', 'refund current', 'refund upcoming'] as const)
      it('keeps a fresh bound permission and the correct period during early renewal: ' + scenario, async () => {
        const { first: db, cleanup } = await disposableDatabase(driver, process.env.INTEGRITY_DATABASE_URL);
        try {
          const product = 'notes', sku = 'notes.monthly', chain = 'original', token = randomUUID();
          const now = Date.now(), cutoff = now - 300_000, start = now - 120_000;
          const account = { billing_account_id: 101, product_code: product };
          const scope = { provider: 'apple', provider_environment: 'sandbox' };
          const rights = { ...scope, provider_product_id: sku, purchase_kind: 'subscription' };
          await db('billing_products').insert({ product_code: product, name: 'Notes', default_provider: 'apple' });
          await db('billing_accounts').insert([101, 102].map(id => ({
            id, product_code: product, external_account_id: String(id), external_account_type: 'user'
          })));
          await db('billing_apple_account_links').insert({ ...account, provider_environment: 'sandbox',
            bundle_id: 'fixture', app_account_token: token });
          await db('billing_subscriptions').insert({ ...account, ...scope, id: 22, plan_code: 'monthly',
            provider_subscription_id: chain, status: 'canceled', current_period_end: new Date(cutoff) });
          const issue = async (id: number, from: number, until: number, created = from) => {
            await db('billing_test_purchase_authorizations').insert({ ...account, ...rights, id,
              valid_from: new Date(from), expires_at: new Date(until), created_at: new Date(created),
              status: 'active', max_distinct_transactions: 1, batch_id: 'fixture', reason_code: 'test',
              idempotency_key: 'test-' + id, created_by_subject: 'fixture' });
          };
          await issue(1, cutoff - 300_000, cutoff);
          const priorKey = createHash('sha256').update('apple:sandbox:' + chain).digest('hex');
          await db('billing_test_purchase_consumptions').insert({ ...rights, authorization_id: 1,
            billing_account_id: 101, subscription_id: 22, provider_transaction_key: priorKey });

          const receipt = { originalTransactionId: chain, productId: sku, type: 'Auto-Renewable Subscription',
            transactionReason: 'PURCHASE', inAppOwnershipType: 'PURCHASED', appAccountToken: token,
            purchaseDate: start, expiresDate: now + 50_000, price: 5990 };
          const txs: Record<string, object> = {
            purchase: receipt,
            renewal: { ...receipt, transactionReason: 'RENEWAL', purchaseDate: receipt.expiresDate, expiresDate: now + 600_000 },
            gap: { ...receipt, transactionReason: 'RENEWAL', purchaseDate: receipt.expiresDate + 1, expiresDate: now + 600_000 },
            beyondCutoff: { ...receipt, transactionReason: 'RENEWAL', purchaseDate: now + 120_000, expiresDate: now + 600_000 },
            futurePurchase: { ...receipt, purchaseDate: receipt.expiresDate, expiresDate: now + 600_000 },
            oldRenewal: { ...receipt, transactionReason: 'RENEWAL', purchaseDate: start - 1 },
            differentProduct: { ...receipt, productId: 'notes.other' },
            stale: { ...receipt, purchaseDate: cutoff - 1000 },
            unbound: { ...receipt, appAccountToken: undefined },
            other: { ...receipt, appAccountToken: randomUUID() }
          };
          const apple = {
            verifySignedTransaction: async (id: string) => ({
              transaction: { ...txs[id], transactionId: id }, signedTransactionInfo: id, providerEnvironment: 'sandbox'
            })
          };
          const options = { apple: { bundleId: 'fixture', verificationMode: 'sandbox' },
            testPurchaseAuthorizationMode: 'enforce' };
          const container = createContainer();
          for (const [id, value] of [
            [TYPES.Knex, db], [TYPES.BillingProviderRegistry, { getProvider: () => apple }],
            [TYPES.LoggerService, { info() {}, warn() {}, debug() {}, error() {} }],
            [TYPES.ProviderMappingRepository, { findActiveByProviderPrice: async () => ({ productCode: product, planCode: 'monthly' }) }],
            [TYPES.EntitlementRepository, { list: async () => [
              { featureKey: 'usage.ai_credits.monthly', value: { value: 250 } },
              { featureKey: 'usage.ai_credits.rollover', value: { value: true } }
            ] }],
            [TYPES.ReviewAccessOptions, options]
          ] as const) {
            await container.unbind(id);
            container.bind(id).toConstantValue(value);
          }
          const service = container.get<AppleTransactionService>(TYPES.AppleTransactionService);
          const verify = (signedTransactionInfo: string, accountId = '101') => service.verify(product,
            { accountId, accountType: 'user', signedTransactionInfo });
          const expectDenied = async (id: string, code = 'test_purchase_not_authorized', accountId = '101') => {
            const result = await verify(id, accountId).catch(error => error);
            expect(result, id).to.have.property('code', code);
          };
          const claims = () => db('billing_test_purchase_consumptions').orderBy('id');
          const original = await claims();

          await expectDenied('purchase');
          await issue(2, cutoff + 1, now + 90_000, start + 1); // A later permission cannot admit an old proof.
          await expectDenied('purchase');
          await issue(3, cutoff + 1, now + 120_000);
          await expectDenied('renewal');
          await expectDenied('futurePurchase');
          await expectDenied('oldRenewal');
          await expectDenied('differentProduct');
          await expectDenied('stale');
          await expectDenied('unbound');
          await expectDenied('other', 'apple_account_binding_mismatch');
          await expectDenied('purchase', 'apple_account_binding_mismatch', '102');
          options.apple.verificationMode = 'dual';
          await expectDenied('purchase', 'apple_recovery_unavailable');
          options.apple.verificationMode = 'sandbox';
          expect(await claims()).to.deep.equal(original);
          expect(await db('billing_credit_grants')).to.have.length(0);

          // The same proof arriving twice must consume just one fresh permission.
          const deliveries = await Promise.all([verify('purchase'), verify('purchase')]);
          for (const result of deliveries) expect(result.subscriptionEntitled).to.equal(true);
          const after = await claims();
          expect(after).to.have.length(2);
          expect(after[0]).to.deep.equal(original[0]);
          expect(Number(after[1].authorization_id)).to.equal(3);
          expect(Number(after[1].subscription_id)).to.equal(22);
          expect(await db('billing_apple_deliveries')).to.have.length(1);
          expect(await db('billing_credit_grants')).to.have.length(1);
          await expectDenied('stale');
          await expectDenied('oldRenewal');
          // StoreKit can deliver the next renewal while the current period is still active.
          await expectDenied('gap');
          await expectDenied('beyondCutoff');
          await expectDenied('futurePurchase');
          await db('billing_subscriptions').where({ id: 22 }).update({ status: 'canceled' });
          await expectDenied('renewal');
          await db('billing_subscriptions').where({ id: 22 }).update({ status: 'active' });
          expect(await db('billing_credit_grants')).to.have.length(1);
          const available = () => new UsageDao(db).available(product, 101, 'ai_credits');
          expect(await available()).to.equal(250);
          const periodBefore = await db('billing_subscriptions').where({ id: 22 }).first();
          const notification = (type: 'REFUND' | 'DID_RENEW', id: string) => service.processNotification({
            notificationType: type, signedDate: Date.now(), data: { environment: 'Sandbox', signedTransactionInfo: id }
          });
          for (const attempt of [() => verify('renewal'), () => notification('DID_RENEW', 'renewal')]) {
            const pending = await attempt().catch(error => error);
            expect(pending).to.include({ status: 503, code: 'apple_recovery_preflight_unavailable' });
            expect(pending.retryAfterSeconds).to.be.within(1, 50);
          }
          expect(await db('billing_subscriptions').where({ id: 22 }).first()).to.deep.equal(periodBefore);
          expect(await claims()).to.deep.equal(after);
          expect(await db('billing_credit_grants')).to.have.length(1);
          expect(await db('billing_apple_deliveries')).to.have.length(1);
          expect(await available()).to.equal(250);
          if (scenario !== 'renew') {
            const current = scenario === 'refund current';
            for (let attempt = 0; attempt < 2; attempt++)
              await notification('REFUND', current ? 'purchase' : 'renewal');
            const sub = await db('billing_subscriptions').where({ id: 22 }).first();
            expect(sub.status).to.equal(current ? 'canceled' : 'active');
            expect(await available()).to.equal(current ? 0 : 250);
            expect(await db('billing_credit_grants')).to.have.length(1);
            expect(await claims()).to.deep.equal(after);
            if (current) return;
          }
          const clock = sinon.useFakeTimers({ now: receipt.expiresDate + 1_000, toFake: ['Date'] });
          try {
            if (scenario === 'refund upcoming') {
              await notification('DID_RENEW', 'renewal');
              expect((await verify('renewal')).subscriptionEntitled).to.equal(false);
              expect(await db('billing_credit_grants')).to.have.length(1);
              expect(await claims()).to.deep.equal(after);
              return;
            }
            expect((await verify('renewal')).subscriptionEntitled).to.equal(true);
            expect((await verify('renewal')).subscriptionEntitled).to.equal(true);
            expect(await available()).to.equal(500);
            const current = await db('billing_subscriptions').where({ id: 22 }).first();
            expect(new Date(current.current_period_end).getTime()).to.equal(now + 120_000);
            expect(await db('billing_apple_deliveries')).to.have.length(2);
            expect(await db('billing_credit_grants')).to.have.length(2);
            await db('billing_test_purchase_authorizations').where({ id: 3 }).update({ status: 'revoked' });
            await issue(4, cutoff + 1, now + 300_000);
            await expectDenied('renewal');
            await expectDenied('purchase');
          } finally {
            clock.restore();
          }
          expect(await claims()).to.deep.equal(after);
          expect(await db('billing_credit_grants')).to.have.length(2);
        } finally {
          await cleanup();
        }
      });
    });
}
