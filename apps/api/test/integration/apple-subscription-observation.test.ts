import { createHash, randomUUID } from 'node:crypto';
import { expect } from 'chai';
import sinon from 'sinon';
import { createContainer } from '../../src/di/inversify.config.js';
import { TYPES } from '../../src/di/types.js';
import type { AppleTransactionService } from '../../src/modules/apple/application/AppleTransactionService.js';
import { MissingSandboxChain, type AppleSubscriptionSnapshot } from '../../src/modules/apple/domain/AppleSubscriptionObservation.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

for (const driver of ['sqlite','pg'] as const) {
  (driver === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)(
    'Verified Apple status reconciliation on ' + driver, function () {
      this.timeout(30_000);
      for (const scenario of ['renewal', 'cancel', 'expire', 'refund', 'authority', 'mismatch', 'outage', 'race', 'dual', 'old-test', 'live-shaped'])
      it(scenario, async () => {
        const { first: db, second, cleanup } = await disposableDatabase(driver, process.env.INTEGRITY_DATABASE_URL);
        const old = process.env.APP_ENVIRONMENT;
        try {
          const sandbox = scenario !== 'live-shaped';
          process.env.APP_ENVIRONMENT = sandbox ? 'staging' : 'test';
          const environment = sandbox ? 'sandbox' as const : 'production' as const;
          const productCode = 'notes', planCode = 'monthly', sku = 'notes.monthly', chainId = 'chain';
          const scope = { productCode, billingAccountId: 101, chainId, environment };
          const owner = { product_code: productCode, billing_account_id: 101 };
          const token = randomUUID(), now = Date.now(), start = now - (scenario === 'old-test' ? 7_500_000 : 60_000), cutoff = now + 200_000;
          const previousEnd = ['cancel','refund'].includes(scenario) ? now + 30_000 :
            now - (scenario === 'old-test' ? 7_200_000 : 10_000);
          const previous = { transactionId: 'old', originalTransactionId: chainId, appAccountToken: token,
            type:'Auto-Renewable Subscription', productId:sku, subscriptionGroupIdentifier:'group', price:5990,
            inAppOwnershipType:'PURCHASED', transactionReason:'PURCHASE', environment, bundleId:'fixture',
            purchaseDate:start, expiresDate:previousEnd, signedDate:start };
          const sourceTransactionId = environment + ':old';
          await db('billing_products').insert({ product_code: productCode, name:'Notes', default_provider:'apple' });
          await db('billing_accounts').insert({ id:101, product_code:productCode, external_account_id:'101', external_account_type:'user' });
          await db('billing_apple_account_links').insert({ ...owner, provider_environment:environment, bundle_id:'fixture', app_account_token:token });
          await db('billing_subscriptions').insert({ ...owner, id:22, provider:'apple',provider_environment:environment,
            provider_subscription_id:chainId, plan_code:planCode, status:'active', current_period_start:new Date(start),
            current_period_end:new Date(previousEnd), metadata_json:JSON.stringify({ transaction:previous, sourceTransactionId }) });
          await db('billing_apple_deliveries').insert({ product_code:productCode, environment, account_id:101,
            transaction_id:'old', store_product_id:sku });
          if (sandbox) {
            const rights = { provider:'apple', provider_environment:environment, provider_product_id:sku, purchase_kind:'subscription' };
            await db('billing_test_purchase_authorizations').insert({ ...owner,...rights,id:7, valid_from:new Date(start - 1000),
              created_at:new Date(start - 1000), expires_at:new Date(cutoff), status:'active', max_distinct_transactions:1,
              reason_code:'fixture',batch_id:'test', idempotency_key:'auth', created_by_subject:'test' });
            const key = createHash('sha256').update('apple:sandbox:' + chainId).digest('hex');
            await db('billing_test_purchase_consumptions').insert({ ...rights, billing_account_id:101, subscription_id:22,
              authorization_id:7, provider_transaction_key:key + ':purchase:' + start + ':' +
                createHash('sha256').update('apple:sandbox:old').digest('hex') });
          }
          const tx = ['refund','cancel','expire'].includes(scenario) ? previous :
            { ...previous, transactionId:'next', transactionReason:'RENEWAL', purchaseDate:previousEnd + 4_000,
              expiresDate:now + 300_000, signedDate:now - 2_000 };
          const snapshot: AppleSubscriptionSnapshot = { status:1, verified:{ transaction:tx, providerEnvironment:environment,
            signedTransactionInfo:'fixture' }, renewalInfo:{ originalTransactionId:chainId,productId:sku,
              autoRenewProductId:sku,autoRenewStatus:1,environment,signedDate:now - 2_000 } };
          const apple = { subscriptionSnapshot:sinon.stub().callsFake(async () => snapshot) };
          const options = { apple:{ bundleId:'fixture',verificationMode:environment as string },testPurchaseAuthorizationMode:'enforce' };
          const container = createContainer();
          for (const [id,value] of [
            [TYPES.Knex, db], [TYPES.BillingProviderRegistry, { getProvider: () => apple }],
            [TYPES.LoggerService, { info() {}, warn() {}, debug() {}, error() {} }],
            [TYPES.ProviderMappingRepository, { findActiveByProviderPrice:async () => ({ productCode, planCode }) }],
            [TYPES.EntitlementRepository, { list:async () => [{ featureKey:'usage.ai_credits.monthly',value:{value:250} }] }],
            [TYPES.ReviewAccessOptions, options]
          ] as const) {
            await container.unbind(id);
            container.bind(id).toConstantValue(value);
          }
          const service = container.get<AppleTransactionService>(TYPES.AppleTransactionService);
          const sync = async (signal?:AbortSignal) => (await service.reconcileSubscription(scope,signal)).outcome;
          const row = () => db('billing_subscriptions').first();
          const initial = await row();
          const grants = () => db('billing_credit_grants').orderBy('id');
          const claims = () => db('billing_test_purchase_consumptions').orderBy('id');
          if (scenario === 'dual') options.apple.verificationMode = 'dual';
          if (scenario === 'dual') {
            expect(await sync()).equal('review');
            expect(await grants()).length(0);
            // Dual-mode verification can only reuse a finalized original claim.
            await db('billing_test_purchase_consumptions').update({provider_transaction_key:
              createHash('sha256').update('apple:sandbox:' + chainId).digest('hex')});
            options.testPurchaseAuthorizationMode = 'audit';
            expect(await sync()).equal('review');
            options.testPurchaseAuthorizationMode = 'enforce';
          }
          const before = await claims();
          if (scenario === 'old-test') {
            apple.subscriptionSnapshot.rejects(new MissingSandboxChain());
            expect(await sync()).equal('review');
            apple.subscriptionSnapshot.rejects(new Error('provider unavailable'));
            expect((await sync().catch(e => e)).code).equal('apple_status_unavailable');
            expect(await row()).deep.equal(initial);
            expect(await claims()).deep.equal(before);
            expect(await grants()).length(0);
          } else if (['renewal','dual','race'].includes(scenario) || !sandbox) {
            if (scenario === 'race') {
              let release!: () => void;
              let notify!: () => void;
              const pending = new Promise<void>(resolve => { release = resolve; });
              const ready = new Promise<void>(resolve => { notify = resolve; });
              apple.subscriptionSnapshot.onFirstCall().callsFake(async () => { notify(); await pending; return snapshot; });
              const late = sync();
              await ready;
              expect(await sync()).equal('active');
              release();
              expect(await late).equal('stale');
            } else expect(await sync()).equal('active');
            const renewed = await row();
            const allowance = await grants();
            expect(allowance).length(1);
            expect(Number(allowance[0].original_amount)).equal(250);
            expect(new Date(renewed.current_period_start).getTime()).equal(previousEnd + 4_000);
            expect(new Date(renewed.current_period_end).getTime()).equal(sandbox ? cutoff : tx.expiresDate);
            expect(new Date(allowance[0].period_end).getTime()).equal(sandbox ? cutoff : tx.expiresDate);
            expect(await sync()).equal('active');
            expect(await row()).deep.equal(renewed);
            expect(await grants()).deep.equal(allowance);
            snapshot.status = 2;
            snapshot.verified.transaction = previous;
            expect(await sync()).equal('stale');
            expect(await row()).deep.equal(renewed);
            expect(await db('billing_apple_deliveries')).length(2);
          } else if (scenario === 'cancel') {
            snapshot.renewalInfo.autoRenewStatus = 0;
            expect(await sync()).equal('canceled');
            const canceled = await row();
            expect(canceled.status).equal('active');
            expect(Boolean(canceled.cancel_at_period_end)).equal(true);
            expect(canceled.current_period_end).deep.equal(initial.current_period_end);
            snapshot.renewalInfo.autoRenewStatus = 1;
            snapshot.renewalInfo.signedDate = now - 3_000;
            expect(await sync()).equal('stale');
            expect(await row()).deep.equal(canceled);
            snapshot.renewalInfo.signedDate = now - 1_000;
            expect(await sync()).equal('active');
            expect(Boolean((await row()).cancel_at_period_end)).equal(false);
            snapshot.renewalInfo.signedDate = now;
            expect(await sync()).equal('active');
            const observed = await row();
            snapshot.renewalInfo.signedDate = now - 500;
            snapshot.renewalInfo.autoRenewStatus = 0;
            expect(await sync()).equal('stale');
            expect(await row()).deep.equal(observed);
            expect(await grants()).length(0);
          } else if (scenario === 'expire') {
            await db('billing_test_purchase_authorizations').update({ expires_at:new Date(now - 1) });
            snapshot.status = 2;
            expect(await sync()).equal('expired');
            const expired = await row();
            expect(expired.status).equal('canceled');
            expect(expired.current_period_end).deep.equal(initial.current_period_end);
            expect(await sync()).equal('expired');
            expect(await row()).deep.equal(expired);
          } else if (scenario === 'refund') {
            snapshot.status = 5;
            snapshot.verified.transaction.revocationDate = now - 1_000;
            snapshot.verified.transaction.signedDate = now;
            expect(await sync()).equal('revoked');
            expect(await sync()).equal('revoked');
            expect((await row()).status).equal('canceled');
            expect(await db('billing_apple_period_financial_events')).length(1);
            snapshot.status = 1;
            delete snapshot.verified.transaction.revocationDate;
            expect(await sync()).equal('stale');
          } else if (scenario === 'authority') {
            if (driver === 'pg') {
              const revoke = await second.transaction();
              let locked = false;
              const onQuery = ({ sql }: { sql: string }) => {
                if (sql.includes('billing_test_purchase_consumptions') && sql.includes('for update')) locked = true;
              };
              db.on('query', onQuery);
              try {
                await revoke('billing_test_purchase_authorizations').update({ status: 'revoked' });
                const observing = sync();
                for (let i = 0; !locked && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 10));
                await revoke.commit();
                expect(await observing).equal('review');
                expect(locked).equal(true);
                expect(await row()).deep.equal(initial);
                expect(await grants()).length(0);
              } finally {
                db.removeListener('query', onQuery);
                if (!revoke.isCompleted()) await revoke.rollback();
              }
            } else await db('billing_test_purchase_authorizations').update({ status:'revoked' });
            expect(await sync()).equal('review');
            await db('billing_test_purchase_authorizations').update({ status:'active',expires_at:new Date(now - 1) });
            expect(await sync()).equal('review');
            expect(await row()).deep.equal(initial);
          } else if (scenario === 'mismatch') {
            expect((await service.reconcileSubscription({...scope,billingAccountId:102})).outcome).equal('review');
            expect(apple.subscriptionSnapshot.callCount).equal(0);
            for (const patch of [{ productId:'other' },{ originalTransactionId:'other' },{ appAccountToken:randomUUID() },
              { environment:'Production' },{ bundleId:'other' }, { isUpgraded:true },{ transactionReason:'PURCHASE' },
              { purchaseDate:previousEnd - 1 }]) {
              snapshot.verified.transaction = { ...tx,...patch };
              expect(await sync(), JSON.stringify(patch)).equal('review');
            }
            snapshot.verified.transaction = tx;
            snapshot.status = 3;
            expect(await sync()).equal('retry');
            snapshot.status = 4;
            expect(await sync()).equal('grace');
            snapshot.status = 2;
            expect(await sync()).equal('review');
            snapshot.status = 1;
            snapshot.verified.transaction = { ...tx,purchaseDate:now+60_000 };
            expect((await sync().catch(e=>e)).code).equal('apple_recovery_preflight_unavailable');
            expect(await row()).deep.equal(initial);
          } else {
            apple.subscriptionSnapshot.rejects(new MissingSandboxChain());
            expect((await sync().catch(e => e)).code).equal('apple_status_unavailable');
            apple.subscriptionSnapshot.rejects(new Error('sensitive-provider-message'));
            const failure = await sync().catch(e => e);
            expect(failure.code).equal('apple_status_unavailable');
            expect(failure.message).not.contain('sensitive');
            const controller = new AbortController();
            apple.subscriptionSnapshot.callsFake(async () => { controller.abort(); return snapshot; });
            expect((await sync(controller.signal).catch(e=>e)).code).equal('apple_status_unavailable');
            const clock = sinon.useFakeTimers({ toFake:['setTimeout','clearTimeout'] });
            try {
              let release!: () => void;
              let notify!: () => void;
              const pending = new Promise<void>(resolve => { release = resolve; });
              const ready = new Promise<void>(resolve => { notify = resolve; });
              apple.subscriptionSnapshot.callsFake(async () => { notify(); await pending; return snapshot; });
              const slow = sync().catch(e => e);
              await ready;
              await clock.tickAsync(15_001);
              expect((await slow).code).equal('apple_status_unavailable');
              release();
              await clock.tickAsync(5);
            } finally { clock.restore(); }
            expect(await row()).deep.equal(initial);
          }
          if (sandbox && !['renewal','dual','race'].includes(scenario)) expect(await grants()).length(0);
          expect(await claims()).deep.equal(before);
        } finally {
          if (old === undefined) delete process.env.APP_ENVIRONMENT;
          else process.env.APP_ENVIRONMENT = old;
          await cleanup();
        }
      });
    });
}
