import { createHash, randomUUID } from 'node:crypto';
import { expect } from 'chai';
import sinon from 'sinon';
import { createContainer } from '../../src/di/inversify.config.js';
import { TYPES } from '../../src/di/types.js';
import type { AppleTransactionService } from '../../src/modules/apple/application/AppleTransactionService.js';
import { AppleProviderAdapter } from '../../src/modules/providers/infrastructure/apple/AppleProviderAdapter.js';
import type { ReviewAccessOptions } from '../../src/modules/review-access/domain/ReviewAccessOptions.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

for (const driver of ['sqlite', 'pg'] as const) {
  (driver === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)(
    'Declined Apple Sandbox repurchase on ' + driver, function () {
      this.timeout(30_000);
      for (const scenario of ['replay', 'signed history', 'deployment', 'permissions', 'delivery evidence']) {
        it(scenario, async () => {
          const { first: db, cleanup } = await disposableDatabase(driver, process.env.INTEGRITY_DATABASE_URL);
          const fake = sinon.createSandbox(), appEnv = process.env.APP_ENVIRONMENT;
          try {
            process.env.APP_ENVIRONMENT = 'staging';
            const product = 'notes', sku = 'notes.monthly', plan = 'monthly', chain = 'served';
            const account = { product_code: product, billing_account_id: 101 };
            const scope = { provider: 'apple', provider_environment: 'sandbox' };
            const token = randomUUID(), start = Date.now() - 3_700_000;
            const period = (transactionId: string, purchaseDate: number, reason: 'PURCHASE' | 'RENEWAL') => ({
              transactionId, transactionReason: reason, originalTransactionId: chain, productId: sku,
              appAccountToken: token, subscriptionGroupIdentifier: 'group', price: 5990,
              type: 'Auto-Renewable Subscription', inAppOwnershipType: 'PURCHASED', environment: 'Sandbox', bundleId: 'fixture',
              purchaseDate, expiresDate: purchaseDate + 300_000
            });
            const prior = period(chain, start - 600_000, 'PURCHASE');
            const sequence = Array.from({ length: 12 }, (_, i) => period('test-' + i, start + i * 300_000, i ? 'RENEWAL' : 'PURCHASE'));
            const initial = sequence[0]!, last = sequence.at(-1)!, middle = sequence[4]!;
            const proofs = [prior, ...sequence];
            const key = { product_code: product, environment: 'sandbox' };
            await db('billing_products').insert({ product_code: product, name: 'Notes', default_provider: 'apple' });
            await db('billing_accounts').insert({ id: 101, product_code: product, external_account_id: '101', external_account_type: 'user' });
            await db('billing_apple_account_links').insert({ ...account, provider_environment: 'sandbox', bundle_id: 'fixture', app_account_token: token });
            // An old row can still say active when the signed period has already ended.
            const previousStatus = scenario === 'replay' ? 'active' : 'canceled';
            await db('billing_subscriptions').insert({ ...account, ...scope, id: 22, plan_code: plan,
              provider_subscription_id: chain, status: previousStatus, current_period_start: new Date(prior.purchaseDate),
              current_period_end: new Date(prior.expiresDate) });
            await db('billing_apple_deliveries').insert({ ...key, account_id: 101, transaction_id: chain, store_product_id: sku });
            const rights = { ...scope, purchase_kind: 'subscription', provider_product_id: sku };
            const issue = (id: number, from: number, until: number, reason = 'test') =>
              db('billing_test_purchase_authorizations').insert({
                ...account, ...rights, id, created_at: new Date(from), valid_from: new Date(from), expires_at: new Date(until),
                status: 'active', max_distinct_transactions: 1, batch_id: 'fixture', reason_code: reason,
                idempotency_key: 'permission-' + id, created_by_subject: 'fixture'
              });
            await issue(1, prior.purchaseDate - 5000, prior.expiresDate);
            const claim = { ...rights, authorization_id: 1, billing_account_id: 101, subscription_id: 22,
              created_at: new Date(prior.purchaseDate + 5000),
              provider_transaction_key: createHash('sha256').update('apple:sandbox:' + chain).digest('hex') };
            await db('billing_test_purchase_consumptions').insert(claim);
            // A missed-period approval cannot authorize an ordinary repurchase. A fresh permission
            // issued during this rejected sequence cannot retroactively authorize it either.
            await issue(2, start - 200_000, Date.now() + 60_000, 'apple_missed_' + prior.purchaseDate);
            await issue(3, last.purchaseDate - 200_000, Date.now() + 1_000_000);

            const options: ReviewAccessOptions = { apple: { bundleId: 'fixture', verificationMode: 'sandbox',
              recoveryEnvironment: 'sandbox' }, testPurchaseAuthorizationMode: 'enforce' };
            const apple = new AppleProviderAdapter();
            const decoded = (tx: typeof initial) => ({ transaction:tx, signedTransactionInfo:tx.transactionId, providerEnvironment:'sandbox' as const });
            fake.stub(apple, 'verifySignedTransaction').callsFake(async id => decoded(proofs.find(tx => tx.transactionId === id)!));
            const state = fake.stub(apple, 'currentSubscription').resolves({ status: 2, verified: decoded(last) });
            const signedTransactions = proofs.map(p => p.transactionId);
            const history = fake.stub().resolves({ signedTransactions, hasMore: false });
            Object.assign(apple, { appStoreClient: () => ({ getTransactionHistory: history }) });
            const container = createContainer();
            for (const [id, value] of [
              [TYPES.Knex, db], [TYPES.BillingProviderRegistry, { getProvider: () => apple }],
              [TYPES.LoggerService, { info() {}, warn() {}, debug() {}, error() {} }],
              [TYPES.ProviderMappingRepository, { findActiveByProviderPrice: async () => ({ productCode:product, planCode:plan }) }],
              [TYPES.ReviewAccessOptions, options]
            ] as const) {
              await container.unbind(id);
              container.bind(id).toConstantValue(value);
            }
            const service = container.get<AppleTransactionService>(TYPES.AppleTransactionService);
            const resolve = (tx: typeof initial) => service.resolve(product, '101', tx.transactionId);
            const refuse = async () => {
              const result = await resolve(last);
              expect(result.finishAllowed).to.equal(false);
              expect(result.disposition).not.to.equal('sandbox_test_declined');
            };
            if (scenario === 'replay') {
              for (const proof of [...sequence, initial]) {
                expect(await resolve(proof)).to.deep.include({ subscriptionState:'expired', disposition:'sandbox_test_declined',
                  environment:'sandbox', finishAllowed:true, transactionId:proof.transactionId, accountScope:'101' });
              }
              const apply = await service.verify(product, { accountId: '101', accountType: 'user',
                signedTransactionInfo: last.transactionId, applyMissedPurchase: true }).catch(error => error);
              expect(apply.code).to.equal('apple_recovery_review_required');
              expect(await db('billing_apple_deliveries').pluck('transaction_id')).deep.equal([chain]);
              expect(await db('billing_test_purchase_consumptions').pluck('authorization_id')).deep.equal([1]);
              for (const table of ['billing_credit_grants', 'billing_plan_access_grants', 'billing_apple_missed_periods', 'billing_product_events'])
                expect(await db(table), table).to.have.length(0);
              expect((await db('billing_subscriptions').first()).status).equal(previousStatus);
            }
            if (scenario === 'signed history') {
              for (const changes of [{ purchaseDate: middle.purchaseDate + 1 }, { appAccountToken:randomUUID() },
                { revocationDate:Date.now() }, { productId:'other' }, { price:0 }, { isUpgraded:true }]) {
                const original = { ...middle };
                Object.assign(middle,changes);
                await refuse();
                Object.assign(middle,original);
              }
              history.resolves({ signedTransactions:signedTransactions.slice(0, -1), hasMore:false });
              await refuse();
              history.resolves({ signedTransactions, hasMore:false });
              state.resolves({ status:1, verified:decoded(last) });
              await refuse();
            }
            if (scenario === 'deployment') {
              for (const env of ['production','development','']) {
                process.env.APP_ENVIRONMENT = env;
                await refuse();
              }
              process.env.APP_ENVIRONMENT = 'staging';
              options.apple.verificationMode = 'dual'; await refuse();
              options.apple.verificationMode = 'sandbox'; options.apple.recoveryEnvironment = 'dual'; await refuse();
              options.apple.recoveryEnvironment = 'sandbox'; options.testPurchaseAuthorizationMode = 'audit'; await refuse();
              options.testPurchaseAuthorizationMode = 'disabled'; await refuse();
              options.testPurchaseAuthorizationMode = 'enforce';
              Object.assign(last,{ environment:'Production' }); await refuse();
            }
            if (scenario === 'permissions') {
              await issue(4, start, start + 1000);
              await refuse();
              await db('billing_test_purchase_authorizations').where({id:4}).update({ status:'revoked' });
              await refuse();
              await db('billing_test_purchase_authorizations').where({id:4}).del();
              await db('billing_test_purchase_consumptions').update({ subscription_id:null });
              await refuse();
              await db('billing_test_purchase_consumptions').del();
              await refuse();
            }
            if (scenario === 'delivery evidence') {
              const exact = { ...key, transaction_id:middle.transactionId };
              await db('billing_apple_deliveries').insert({ ...exact, account_id:101, store_product_id:sku });
              await refuse();
              await db('billing_apple_deliveries').where(exact).del();
              await db('billing_apple_period_financial_events').insert({ ...exact, chain_id:chain, state:'reversed' });
              await refuse();
              await db('billing_apple_period_financial_events').del();
              await db('billing_apple_missed_periods').insert({ ...exact, chain_id:chain, status:'revoked' });
              await refuse();
              await db('billing_apple_missed_periods').del();
              await db('billing_credit_grants').insert({ ...account, grant_id:'test', grant_type:'monthly_subscription',
                meter_code:'ai_credits', original_amount:250, remaining_amount:250, source_provider:'apple',
                source_type:'subscription', source_id:'apple:' + chain + ':' + new Date(middle.purchaseDate).toISOString(),
                metadata_json: JSON.stringify({ providerEnvironment:'sandbox' }) });
              await refuse();
            }
          } finally {
            if (appEnv === undefined) delete process.env.APP_ENVIRONMENT;
            else process.env.APP_ENVIRONMENT = appEnv;
            fake.restore();
            await cleanup();
          }
        });
      }
    });
}
