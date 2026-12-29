import { createHash, randomUUID } from 'node:crypto';
import { expect } from 'chai';
import sinon from 'sinon';
import { WorkLeaseDao } from '../../src/modules/jobs/infrastructure/persistence/WorkLeaseDao.js';
import { config } from '../../src/config.js';
import { persistRecoveryEvent } from '../../src/modules/apple/infrastructure/persistence/RecoveryProductEvents.js';
import { createContainer } from '../../src/di/inversify.config.js';
import { TYPES } from '../../src/di/types.js';
import type { AppleTransactionService } from '../../src/modules/apple/application/AppleTransactionService.js';
import { AppleMissedPeriodDao } from '../../src/modules/apple/infrastructure/persistence/AppleMissedPeriodDao.js';
import { AppleRecoveryDao } from '../../src/modules/apple/infrastructure/persistence/AppleRecoveryDao.js';
import { AppleProviderAdapter } from '../../src/modules/providers/infrastructure/apple/AppleProviderAdapter.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

for (const driver of ['sqlite', 'pg'] as const) {
  (driver === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)(
    'Apple same-owner delivery gap on ' + driver, function () {
      this.timeout(30_000);
      // The environment is a field on synthetic, already-decoded proofs. No provider calls.
      for (const [environment, refund] of [
        ['sandbox', 'none'], ['production', 'none'], ['production', 'current'], ['production', 'upcoming'],
        ['production', 'direct revocation'], ['production', 'confirmed gap'], ['sandbox', 'confirmed gap'],
        ['sandbox', 'after renewals'], ['production', 'after renewals'],
        ['sandbox', 'stripe before'], ['production', 'stripe before'], ['sandbox', 'stripe during'],
        ['production', 'stripe during'], ['production', 'stripe after'],
        ['production', 'stripe scheduled'], ['sandbox', 'stripe deletion replay']
      ] as const) {
        it(`isolates an expired unmatched renewal from a valid purchase and upcoming period (${environment}, refund: ${refund})`, async () => {
          const { first: db, cleanup } = await disposableDatabase(driver, process.env.INTEGRITY_DATABASE_URL);
          const fake = sinon.createSandbox();
          try {
            const product = 'notes', sku = 'notes.monthly', plan = 'monthly', chain = 'original';
            const account = { product_code: product, billing_account_id: 101 };
            const scope = { provider: 'apple', provider_environment: environment };
            const token = randomUUID(), now = Date.now();
            const period = (transactionId: string, transactionReason: 'PURCHASE' | 'RENEWAL', start: number, end: number) => ({
              transactionId, transactionReason, originalTransactionId: chain, productId: sku,
              appAccountToken: token, subscriptionGroupIdentifier: 'group', price: 5990,
              type: 'Auto-Renewable Subscription', inAppOwnershipType: 'PURCHASED',
              purchaseDate: now + start, expiresDate: now + end
            });
            const original = period(chain, 'PURCHASE', -800_000, -500_000);
            const missed = period('missed', 'RENEWAL', -500_000, -200_000);
            const fresh = period('fresh', 'PURCHASE', -100_000, 200_000);
            const next = period('next', 'RENEWAL', 200_000, 500_000);
            const proofs = [original, missed, fresh, next];
            await db('billing_products').insert({ product_code: product, name: 'Notes', default_provider: 'apple' });
            await db('billing_accounts').insert({ id: 101, product_code: product, external_account_id: '101', external_account_type: 'user' });
            await db('billing_apple_account_links').insert({ ...account, provider_environment: environment, bundle_id: 'fixture', app_account_token: token });
            await db('billing_subscriptions').insert({ ...account, ...scope, id: 22, plan_code: plan,
              provider_subscription_id: chain, status: 'canceled', current_period_start: new Date(original.purchaseDate),
              current_period_end: new Date(original.expiresDate) });
            await db('billing_apple_deliveries').insert({ product_code: product, environment, account_id: 101,
              transaction_id: chain, store_product_id: sku });

            const rights = { ...scope, purchase_kind: 'subscription', provider_product_id: sku };
            const issue = (id: number, from: number, until: number) => db('billing_test_purchase_authorizations').insert({
              ...account, ...rights, id, created_at: new Date(from), valid_from: new Date(from), expires_at: new Date(until),
              status: 'active', max_distinct_transactions: 1, batch_id: 'fixture', reason_code: 'test',
              idempotency_key: 'permission-' + id, created_by_subject: 'fixture'
            });
            if (environment === 'sandbox') {
              await issue(1, original.purchaseDate, original.expiresDate);
              await db('billing_test_purchase_consumptions').insert({ ...rights, authorization_id: 1, billing_account_id: 101,
                subscription_id: 22, provider_transaction_key: createHash('sha256').update('apple:sandbox:' + chain).digest('hex') });
              await issue(2, fresh.purchaseDate - 10_000, next.expiresDate + 10_000);
            }

            const apple = new AppleProviderAdapter();
            const decoded = (tx: typeof original) => ({ transaction: tx, signedTransactionInfo: tx.transactionId, providerEnvironment: environment });
            fake.stub(apple, 'verifySignedTransaction').callsFake(async id => {
              if (id === 'upgraded-next') {
                const upgraded = { ...next, isUpgraded: true };
                return decoded(upgraded);
              }
              if (id === 'revoked-next') {
                const revoked = { ...next, revocationDate: Date.now(), signedDate: Date.now() };
                return decoded(revoked);
              }
              return decoded(proofs.find(tx => tx.transactionId === id)!);
            });
            const state = fake.stub(apple, 'currentSubscription').resolves({ status: 2, verified: decoded(missed) });
            // Exercise the normal signed history validation. No missing transactions, token changes or gaps.
            const history = fake.stub().resolves({ signedTransactions: [chain, missed.transactionId], hasMore: false });
            Object.assign(apple, { appStoreClient: () => ({ getTransactionHistory: history }) });
            const recovery = new AppleRecoveryDao(db);
            const eligible = fake.spy(recovery, 'missedPeriodsEligible');
            const container = createContainer();
            for (const [id, value] of [
              [TYPES.Knex, db], [TYPES.BillingProviderRegistry, { getProvider: () => apple }],
              [TYPES.AppleRecoveryRepository, recovery],
              [TYPES.LoggerService, { info() {}, warn() {}, debug() {}, error() {} }],
              [TYPES.ProviderMappingRepository, { findActiveByProviderPrice: async () => ({ productCode: product, planCode: plan }) }],
              [TYPES.EntitlementRepository, { list: async () => [{ featureKey: 'usage.ai_credits.monthly', value: { value: 250 } }] }],
              [TYPES.ReviewAccessOptions, { apple: { bundleId: 'fixture', verificationMode: environment, recoveryEnvironment: environment },
                testPurchaseAuthorizationMode: 'enforce' }]
            ] as const) {
              await container.unbind(id);
              container.bind(id).toConstantValue(value);
            }

            const service = container.get<AppleTransactionService>(TYPES.AppleTransactionService);
            const resolve = (tx: typeof original) => service.resolve(product, '101', tx.transactionId);
            const verify = (tx: typeof original, applyMissedPurchase = false) => service.verify(product,
              { accountId: '101', accountType: 'user', signedTransactionInfo: tx.transactionId, applyMissedPurchase });
            const notify = (kind: 'DID_RENEW' | 'REFUND', tx: typeof original) => service.processNotification({
              notificationType: kind, signedDate: Date.now(), data: {
                environment: environment === 'sandbox' ? 'Sandbox' : 'Production', signedTransactionInfo: tx.transactionId
              }
            });
            const assertLedger = async (...paid: (typeof original)[]) => {
              const sub = await db('billing_subscriptions').where({ provider_subscription_id: chain, ...scope }).first();
              expect(Number(sub.billing_account_id)).equal(101);
              expect(sub.status).equal(paid.length ? 'active' : 'canceled');
              expect(new Date(sub.current_period_start).getTime()).equal((paid.at(-1) ?? original).purchaseDate);
              expect(new Date(sub.current_period_end).getTime()).equal((paid.at(-1) ?? original).expiresDate);
              expect(await db('billing_apple_deliveries').pluck('transaction_id')).to.have.members([chain, ...paid.map(tx => tx.transactionId)]);
              const grants = await db('billing_credit_grants').orderBy('period_start');
              expect(grants.map(g => [Number(g.billing_account_id), new Date(g.period_start).getTime(), Number(g.original_amount)]))
                .to.deep.equal(paid.map(tx => [101, tx.purchaseDate, 250]));
              if (paid.length) {
                expect(grants.at(-1).status).equal('active');
                expect(Number(grants.at(-1).remaining_amount)).equal(250);
              }
              expect(await db('billing_plan_access_grants')).to.have.length(0);
              expect(await db('billing_apple_missed_periods').where({ status: 'applied' })).to.have.length(0);
              const claims = await db('billing_test_purchase_consumptions').orderBy('id').pluck('authorization_id');
              expect(claims.map(Number)).to.deep.equal(environment === 'production' ? [] : paid.length ? [1, 2] : [1]);
            };

            if (refund === 'after renewals' || refund.startsWith('stripe ')) {
              fake.stub(config.productEvents, 'enabled').value(true);
              const first = period('first-renewal', 'RENEWAL', -500_000, -200_000);
              const second = period('second-renewal', 'RENEWAL', -200_000, 100_000);
              const last = period('latest-renewal', 'RENEWAL', 100_000, 400_000);
              for (const p of [original, first, second, last]) {
                p.purchaseDate -= 600_000;
                p.expiresDate -= 600_000;
              }
              proofs.push(first,second,last);
              await db('billing_apple_deliveries').del();
              await db('billing_test_purchase_consumptions').del();
              await db('billing_test_purchase_authorizations').del();
              await db('billing_subscriptions').del();
              const cutoff = second.purchaseDate + 54_000;
              if (environment === 'sandbox') await issue(1, original.purchaseDate - 10_000, cutoff);
              const clock = fake.useFakeTimers({now:original.purchaseDate + 1_000, toFake:['Date']});
              const dbClock = fake.stub(WorkLeaseDao.prototype, 'now').callsFake(async () => new Date());
              for (const p of [original, first, second]) {
                clock.setSystemTime(p.purchaseDate + 1_000);
                expect((await verify(p)).subscriptionEntitled).equal(true);
              }
              dbClock.restore();
              clock.restore();
              expect(await db('billing_product_events').where({event_type:'subscription.activated'})).length(1);
              expect(await db('billing_apple_deliveries')).length(3);
              const originalEnd = environment === 'sandbox' ? cutoff : second.expiresDate;
              expect(new Date((await db('billing_subscriptions').where({provider:'apple'}).first()).current_period_end).getTime()).equal(originalEnd);
              if (environment === 'sandbox') {
                await issue(3,now - 20_000,now + 900_000);
                await db('billing_test_purchase_authorizations').where({id:3}).update({reason_code:'apple_missed_' + last.purchaseDate});
              }
              history.resolves({signedTransactions:[chain,first.transactionId,second.transactionId,last.transactionId],hasMore:false});
              state.resolves({status:2,verified:decoded(last)});
              const allowance = () => db('billing_credit_grants').where({period_start:new Date(second.purchaseDate)});
              await allowance().update({period_end:new Date(originalEnd - 1_000)});
              expect((await resolve(last)).disposition).equal('expired_delivery_unconfirmed');
              // A Stripe cancellation can leave the nominal end a month in the future.
              // The separate subscription must not absorb time it never provided.
              const start = last.purchaseDate;
              const cutoffOffset = refund === 'stripe during' ? 70_000
                : refund === 'stripe after' ? 350_000 : -10_000;
              const scheduled = refund === 'stripe scheduled';
              const stripe = { ...account, plan_code:plan, provider:'stripe', provider_environment:'default',
                provider_subscription_id:'stripe-other', current_period_start:new Date(start - 400_000),
                current_period_end:new Date(now + 86_400_000), status:scheduled ? 'active' : 'canceled',
                cancel_at_period_end:scheduled, updated_at:new Date(refund === 'stripe deletion replay' ? now : start + cutoffOffset) };
              if (refund.startsWith('stripe ')) await db('billing_subscriptions').insert(stripe);
              const deletion = { ...account, provider:'stripe', category:'subscription', summary:'fixture',
                event_type:'customer.subscription.deleted', event_time:new Date(start - 50_000) };
              await db('billing_account_timeline_events').insert({ ...deletion, provider_resource_id:'unrelated' });
              if (refund === 'stripe deletion replay') {
                await db('billing_account_timeline_events').insert({ ...deletion, provider_resource_id:stripe.provider_subscription_id });
              }
              await allowance().update({period_end:new Date(originalEnd)});
              expect(await resolve(last)).include({disposition:'missed_purchase_available',finishAllowed:false});
              expect((await verify(last,true)).fulfilled).equal(true);
              expect((await verify(last,true)).fulfilled).equal(true);
              expect(await resolve(last)).include({disposition:'expired_previously_delivered',finishAllowed:true});
              expect(await db('billing_apple_deliveries')).length(4);
              const access = await db('billing_plan_access_grants');
              const expected = scheduled ? 0 : Math.max(0, 300_000 - Math.max(0, cutoffOffset));
              expect(access).length(expected ? 1 : 0);
              if (expected) {
                expect(new Date(access[0].expires_at).getTime() - new Date(access[0].starts_at).getTime()).equal(expected);
              }
              expect(await db('billing_credit_grants')).length(4);
              expect(await db('billing_apple_missed_periods').pluck('transaction_id')).deep.equal([last.transactionId]);
              expect(new Date((await db('billing_subscriptions').where({provider:'apple'}).first()).current_period_end).getTime()).equal(originalEnd);
              return;
            }

            expect(await resolve(original)).include({ disposition: 'expired_previously_delivered', finishAllowed: true });
            expect(await resolve(missed)).include({ disposition: 'expired_delivery_unconfirmed', subscriptionState: 'expired', finishAllowed: false });
            expect(history.calledOnce).equal(true);
            // A broken history or token check must not accidentally make this test pass.
            expect(eligible.calledOnce).equal(true);
            expect(eligible.firstCall.args[0]).include({ source: 101, destination: 101, chainId: chain, environment });
            expect(eligible.firstCall.args[1].map(p => p.transaction)).to.deep.equal([chain, missed.transactionId]);
            expect(await eligible.firstCall.returnValue).equal(false);
            expect(await verify(missed, true).catch(error => error)).include({ code: 'apple_recovery_review_required' });
            await assertLedger();

            if (refund === 'confirmed gap') {
              fake.stub(config.productEvents, 'enabled').value(true);
              const prior = environment + ':' + chain;
              const metadata = JSON.stringify({sourceTransactionId:prior});
              await db('billing_subscriptions').where({id:22}).update({metadata_json:metadata});
              await db.transaction(tx => persistRecoveryEvent(tx, { productCode:product, billingAccountId:101,
                eventType:'subscription.activated', idempotencyKey:'fixture-activation',
                source:{provider:'apple',resourceType:'transaction',resourceId:prior},
                payload:{subscriptionId:chain,activationTransactionId:chain,planCode:plan,status:'active',
                  currentPeriodStart:new Date(original.purchaseDate).toISOString(),
                  currentPeriodEnd:new Date(original.expiresDate).toISOString()} }));
              if (environment === 'sandbox') {
                // Neither a new general permission nor the original expired one can be used.
                expect((await resolve(missed)).disposition).equal('expired_delivery_unconfirmed');
                await issue(3, now - 30_000, now + 800_000);
                await db('billing_test_purchase_authorizations').where({id:3}).update({reason_code:'apple_missed_' + missed.purchaseDate});
              }
              const offer = {disposition:'missed_purchase_available', finishAllowed:false, subscriptionState:'expired'};
              expect(await resolve(missed)).include(offer);
              await assertLedger();
              // A flag on a client or an earlier offer cannot bypass a later ownership/ledger change.
              await db('billing_subscriptions').where({id:22}).update({metadata_json:'{}'});
              expect(await verify(missed,true).catch(error => error)).include({code:'apple_recovery_review_required'});
              await db('billing_subscriptions').where({id:22}).update({metadata_json:metadata});
              // A support credit, conflicting delivery or refunded period requires review.
              await db('billing_credit_grants').insert({ ...account, grant_id:'manual', grant_type:'admin_grant',
                original_amount:250,remaining_amount:250,meter_code:'ai_credits' });
              expect((await resolve(missed)).disposition).equal('expired_delivery_unconfirmed');
              await db('billing_credit_grants').where({grant_id:'manual'}).del();
              await db('billing_apple_deliveries').where({transaction_id:chain}).update({store_product_id:'wrong'});
              expect((await resolve(missed)).disposition).equal('expired_delivery_unconfirmed');
              await db('billing_apple_deliveries').where({transaction_id:chain}).update({store_product_id:sku});
              const changed = { ...missed, expiresDate: missed.expiresDate + 1 };
              // The provider's signed history must match the submitted dates.
              const badDates = fake.stub(apple,'recoveryPeriods').resolves([
                {transaction:chain, product:sku, start:original.purchaseDate, end:original.expiresDate},
                {transaction:missed.transactionId, product:sku, start:missed.purchaseDate, end:changed.expiresDate}
              ]);
              expect((await resolve(missed)).disposition).equal('expired_delivery_unconfirmed');
              badDates.restore();
              expect(await resolve(missed)).include(offer);
              // With another missing renewal in the signed chain, only the submitted one is authorized.
              const additional = period('later-missed', 'RENEWAL', -200_000, -110_000);
              proofs.push(additional);
              state.resolves({status:2, verified:decoded(additional)});
              history.resolves({signedTransactions:[chain,missed.transactionId,additional.transactionId],hasMore:false});
              expect(await resolve(missed)).include(offer);
              // A failed receipt must leave no compensation, credits or test permission consumed.
              const settle = AppleMissedPeriodDao.prototype.settle;
              const failure = fake.stub(AppleMissedPeriodDao.prototype,'settle').callsFake(async function(
                this: InstanceType<typeof AppleMissedPeriodDao>, ...args: Parameters<typeof settle>) {
                await settle.apply(this,args);
                throw new Error('synthetic interruption before commit');
              });
              expect(await verify(missed,true).catch(error => error)).include({code:'apple_recovery_processing'});
              failure.restore();
              await assertLedger();
              const calls = await Promise.allSettled([verify(missed,true), verify(missed,true)]);
              expect(calls.some(c => c.status === 'fulfilled' && c.value.fulfilled)).equal(true);
              expect(await verify(missed,true)).include({fulfilled:true,subscriptionEntitled:false,transactionId:missed.transactionId});
              expect(await resolve(missed)).include({disposition:'expired_previously_delivered',finishAllowed:true});
              expect((await db('billing_apple_missed_periods')).length).equal(1);
              const access = await db('billing_plan_access_grants');
              expect(access).length(1);
              expect(new Date(access[0].expires_at).getTime()-new Date(access[0].starts_at).getTime()).equal(300_000);
              const grants = await db('billing_credit_grants');
              expect(grants).length(1);
              expect(Number(grants[0].original_amount)).equal(250);
              expect(await db('billing_apple_deliveries').pluck('transaction_id')).members([chain,missed.transactionId]);
              const used = await db('billing_test_purchase_consumptions').pluck('authorization_id');
              expect(used.map(Number)).members(environment === 'sandbox' ? [1,3] : []);

              state.resolves({status:1,verified:decoded(fresh)});
              expect((await verify(fresh)).subscriptionEntitled).equal(true);
              expect((await resolve(fresh)).disposition).equal('delivered');
              await notify('REFUND',missed);
              await notify('REFUND',missed);
              expect((await resolve(missed)).disposition).equal('revoked');
              expect((await resolve(fresh)).disposition).equal('delivered');
              const sub = await db('billing_subscriptions').where({id:22}).first();
              expect(sub.status).equal('active');
              expect(new Date(sub.current_period_end).getTime()).equal(fresh.expiresDate);
              expect(await db('billing_credit_grants')).length(2);
              expect(await db('billing_credit_grants').where({status:'active'})).length(1);
              expect((await db('billing_plan_access_grants').first()).status).equal('revoked');
              return;
            }
            state.resolves({ status: 1, verified: decoded(fresh) });
            expect(await resolve(fresh)).include({ disposition: 'verify_required', finishAllowed: false });
            for (const reply of await Promise.all([verify(fresh), verify(fresh)])) expect(reply.subscriptionEntitled).equal(true);
            expect(await resolve(fresh)).include({ disposition: 'delivered', finishAllowed: true });
            expect(await resolve(missed)).include({ disposition: 'expired_delivery_unconfirmed', subscriptionState: 'active', finishAllowed: false });
            // Neither a late notification nor an old proof can borrow the new receipt or permission.
            if (environment === 'sandbox') {
              expect(await verify(missed).catch(error => error)).include({ code: 'test_purchase_not_authorized' });
              expect(await notify('DID_RENEW', missed).catch(error => error)).include({ code: 'test_purchase_not_authorized' });
            } else {
              await notify('DID_RENEW', missed);
            }
            await assertLedger(fresh);
            expect((await resolve(missed)).finishAllowed).equal(false);
            await notify('REFUND', missed);
            await notify('REFUND', missed);
            expect(await resolve(missed)).include({ disposition: 'revoked', finishAllowed: false });
            expect(await resolve(fresh)).include({ disposition: 'delivered', finishAllowed: true });
            await assertLedger(fresh);

            // An early renewal must not shift the refund target or grant credits before the boundary.
            const clock = fake.useFakeTimers({ now: next.purchaseDate - 50_000, toFake: ['Date'] });
            const activeRow = await db('billing_subscriptions').first();
            for (const attempt of [() => verify(next), () => notify('DID_RENEW', next)]) {
              expect(await attempt().catch(error => error)).include({
                status: 503, code: 'apple_recovery_preflight_unavailable', retryAfterSeconds: 50
              });
              expect(await db('billing_subscriptions').first()).to.deep.equal(activeRow);
              await assertLedger(fresh);
            }
            if (environment === 'production' && refund === 'none') {
              const upgraded = await service.verify(product, {
                accountId: '101', accountType: 'user', signedTransactionInfo: 'upgraded-next'
              }).catch(error => error);
              expect(upgraded).include({ status: 503, code: 'apple_recovery_preflight_unavailable', retryAfterSeconds: 50 });
              state.resolves({ status: 1, verified: decoded(next) });
              const deferred = await service.verify(product, {
                accountId: '101', accountType: 'user', signedTransactionInfo: next.transactionId, recoverSubscription: true
              }, randomUUID()).catch(error => error);
              expect(deferred).include({ status: 503, code: 'apple_recovery_preflight_unavailable', retryAfterSeconds: 50 });
              expect(await db('billing_apple_recovery_operations')).to.have.length(0);
              await assertLedger(fresh);
            }
            if (refund === 'direct revocation') {
              for (let attempt = 0; attempt < 2; attempt++) {
                expect((await service.verify(product, {
                  accountId: '101', accountType: 'user', signedTransactionInfo: 'revoked-next'
                })).subscriptionEntitled).equal(false);
                expect(await resolve(next)).include({ disposition: 'revoked', finishAllowed: false });
                await assertLedger(fresh);
              }
            } else if (refund !== 'none') {
              const target = refund === 'upcoming' ? next : fresh;
              await notify('REFUND', target);
              await notify('REFUND', target);
              expect(await resolve(target)).include({ disposition: 'revoked', finishAllowed: false });
              if (refund === 'upcoming') {
                await assertLedger(fresh);
              } else {
                expect((await db('billing_subscriptions').first()).status).equal('canceled');
                expect((await db('billing_credit_grants').first()).status).equal('revoked');
              }
            }
            clock.setSystemTime(next.purchaseDate);
            state.resolves({ status: 1, verified: decoded(next) });
            if (refund === 'upcoming' || refund === 'direct revocation') {
              await notify('DID_RENEW', next);
              expect((await verify(next)).subscriptionEntitled).equal(false);
              expect(await resolve(next)).include({ disposition: 'revoked', finishAllowed: false });
              expect(await db('billing_apple_deliveries').where({ transaction_id: next.transactionId })).to.have.length(0);
              expect(await db('billing_credit_grants')).to.have.length(1);
              return;
            }
            await Promise.all([notify('DID_RENEW', next), verify(next)]);
            expect(await resolve(next)).include({ disposition: 'delivered', finishAllowed: true });
            expect(await resolve(missed)).include({ disposition: 'revoked', finishAllowed: false });
            await assertLedger(fresh, next);
          } finally {
            fake.restore();
            await cleanup();
          }
        });
      }
    });
}
