import { expect } from 'chai';
import sinon from 'sinon';
import { randomUUID } from 'node:crypto';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { createContainer } from '../../src/di/inversify.config.js';
import { TYPES } from '../../src/di/types.js';
import type { BillingMutationController } from '../../src/modules/mutations/infrastructure/http/BillingMutationController.js';
import type { AppleTransactionService } from '../../src/modules/apple/application/AppleTransactionService.js';
import { AppleProviderAdapter } from '../../src/modules/providers/infrastructure/apple/AppleProviderAdapter.js';

for (const client of ['sqlite','pg'] as const) {
  (client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)('Apple purchase resolution on '+client, function () {
    this.timeout(30000);
    it('preserves signed renewal preferences across restores and orders them within one Apple period', async () => {
      const { first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      try {
        const product = 'purchase_resolution', plan = 'monthly', token = randomUUID(), now = Date.now();
        await db('billing_products').insert({ product_code: product, name: 'Purchase resolution', default_provider: 'apple' });
        await db('billing_accounts').insert({ id: 102, product_code: product, external_account_id: '63', external_account_type: 'user' });
        await db('billing_apple_account_links').insert({ billing_account_id: 102, product_code: product,
          provider_environment: 'sandbox', bundle_id: 'bundle', app_account_token: token });
        const transaction = { transactionId: 'original', originalTransactionId: 'original', productId: 'monthly',
          type: 'Auto-Renewable Subscription', purchaseDate: now - 10000, expiresDate: now + 300000, appAccountToken: token };
        const apple = new AppleProviderAdapter();
        sinon.stub(apple, 'verifySignedTransaction').callsFake(async signedTransactionInfo => ({
          signedTransactionInfo, providerEnvironment: 'sandbox', transaction: { ...transaction }
        }));
        const renewal = sinon.stub(apple, 'verifySignedRenewalInfo');
        const container = createContainer();
        const info = sinon.stub();
        for (const [id, value] of [
          [TYPES.LoggerService, { info, debug: sinon.stub(), warn: sinon.stub(), error: sinon.stub() }],
          [TYPES.Knex, db], [TYPES.BillingProviderRegistry, { getProvider: () => apple }],
          [TYPES.ProductEventOptions, { enabled: true, delivery: { batchSize: 1, maxAttempts: 3, retryBackoffMs: 1 },
            subscribers: [{ key: 'fixture', enabled: true, productCode: product, url: 'https://example.invalid',
              authMode: 'hmac', eventTypes: ['subscription.cancel_scheduled'] }] }],
          [TYPES.ProviderMappingRepository, { findActiveByProviderPrice: async (_provider: string, sku: string) =>
            ({ productCode: product, planCode: sku === 'yearly' ? 'annual' : plan }) }],
          [TYPES.EntitlementRepository, { list: async () => [{ featureKey: 'usage.ai_credits.monthly', value: { value: 250 } }] }],
          [TYPES.ReviewAccessOptions, { apple: { bundleId: 'bundle', verificationMode: 'sandbox', recoveryEnvironment: 'disabled' },
            testPurchaseAuthorizationMode: 'disabled' }]
        ] as const) { await container.unbind(id); container.bind(id).toConstantValue(value); }
        const service = container.get<AppleTransactionService>(TYPES.AppleTransactionService);
        const verify = () => service.verify(product, { accountId: '63', accountType: 'user', signedTransactionInfo: transaction.transactionId });
        const notify = (autoRenewStatus: 0 | 1, signedDate: number, autoRenewProductId = transaction.productId) => {
          renewal.resolves({ originalTransactionId: transaction.originalTransactionId, signedDate, autoRenewStatus, autoRenewProductId });
          return service.processNotification({ notificationType: 'DID_CHANGE_RENEWAL_STATUS',
            data: { environment: 'Sandbox', signedTransactionInfo: transaction.transactionId, signedRenewalInfo: 'renewal' } });
        };
        const check = async (cancel: boolean, signedDate?: number, pending: string | null = null) => {
          const row = await db('billing_subscriptions').first();
          const metadata = JSON.parse(row.metadata_json);
          expect(row.status).equal('active');
          expect(Boolean(row.cancel_at_period_end)).equal(cancel);
          expect(metadata.renewalInfo?.signedDate).equal(signedDate);
          expect(metadata.pendingProductId).equal(pending);
          expect(metadata.pendingPlanCode).equal(pending ? 'annual' : null);
          expect(metadata.pendingEffectiveDate).equal(pending ? new Date(transaction.expiresDate).toISOString() : null);
        };
        const controller = container.get<BillingMutationController>(TYPES.BillingMutationController);
        const json = sinon.stub();
        await controller.execute({
          params: { kind: 'Apple', accountId: '63', operationId: randomUUID() },
          serviceIdentity: { issuer: 'local', clientId: 'test', productCode: product, scopes: ['billing.checkout.create'] },
          body: { accountType: 'user', signedTransactionInfo: transaction.transactionId }
        } as unknown as Parameters<typeof controller.execute>[0], { json } as unknown as Parameters<typeof controller.execute>[1]);
        sinon.assert.calledOnce(json);
        expect(json.firstCall.args[0]).include({ fulfilled: true, subscriptionEntitled: true });
        const summaries = () => info.getCalls().filter(call => call.args[0] === 'billing.apple-verification');
        expect(summaries()).length(1);
        expect(summaries()[0]!.args[1]).to.include.keys('appleAdmissionMs', 'appleAccountMs', 'appleBindingMs',
          'appleAuthorizationMs', 'appleTransactionOpenMs', 'appleChainLockMs', 'appleLifecycleMs',
          'appleAllowanceMs', 'appleFinalizationMs', 'appleCommitMs', 'appleTimelineMs', 'appleReceiptMs');
        await notify(1, now - 4000, 'yearly');
        expect(summaries()).length(1);
        await verify();
        expect(summaries()).length(2);
        expect(summaries()[1]!.args[1]).not.to.have.property('appleReceiptMs');
        await notify(0, now - 5000);
        await check(false, now - 4000, 'yearly');
        const cancellations = () => db('billing_product_events').where({ event_type: 'subscription.cancel_scheduled' });
        expect(await cancellations()).length(0);
        await notify(0, now - 3000);
        await check(true, now - 3000);
        expect((await verify()).subscriptionEntitled).equal(true);
        await check(true, now - 3000);
        await notify(1, now - 2000);
        await check(false, now - 2000);
        await notify(0, now - 1000);
        await check(true, now - 1000);
        expect(await cancellations()).length(1);
        expect(await db('billing_credit_grants')).length(1);
        transaction.transactionId = 'renewal';
        transaction.purchaseDate = transaction.expiresDate;
        transaction.expiresDate += 300000;
        await verify();
        await check(false);
        await service.processNotification({ notificationType: 'REVOKE', signedDate: now + 1,
          data: { environment: 'Sandbox', signedTransactionInfo: transaction.transactionId } });
        expect((await db('billing_subscriptions').first()).status).equal('canceled');
        expect((await verify()).subscriptionEntitled).equal(false);
      } finally { sinon.restore(); await cleanup(); }
    });

    for (const type of ['Consumable','Non-Consumable'] as const) it(type+' rejects a pre-refund proof after persisted full refund', async () => {
      const {first:db,cleanup} = await disposableDatabase(client,process.env.INTEGRITY_DATABASE_URL);
      try {
        const product='purchase_resolution',plan='credit_pack',token=randomUUID();
        await db('billing_products').insert({product_code:product,name:'Purchase resolution',default_provider:'apple'});
        await db('billing_accounts').insert({id:102,product_code:product,external_account_id:'63',external_account_type:'user'});
        await db('billing_apple_account_links').insert({billing_account_id:102,product_code:product,
          provider_environment:'sandbox',bundle_id:'bundle',app_account_token:token});
        const transaction = {transactionId:'purchase',originalTransactionId:'purchase',productId:'credit-pack',
          type,purchaseDate:Date.now()-1000,appAccountToken:token,price:4990,currency:'USD'};
        const apple=new AppleProviderAdapter();
        sinon.stub(apple,'verifySignedTransaction').resolves({transaction,signedTransactionInfo:'pre-refund',providerEnvironment:'sandbox'});
        const container=createContainer();
        for (const [id,value] of [
          [TYPES.Knex,db],[TYPES.BillingProviderRegistry,{getProvider:()=>apple}],
          [TYPES.ProviderMappingRepository,{findActiveByProviderPrice:async()=>({productCode:product,planCode:plan})}],
          [TYPES.EntitlementRepository,{list:async()=>[{featureKey:'usage.ai_credits.topup',value:{type:'number',value:500}}]}],
          [TYPES.ReviewAccessOptions,{apple:{bundleId:'bundle',verificationMode:'sandbox',recoveryEnvironment:'disabled'},testPurchaseAuthorizationMode:'disabled'}]
        ] as const) {await container.unbind(id);container.bind(id).toConstantValue(value);}
        const service=container.get<AppleTransactionService>(TYPES.AppleTransactionService);
        expect((await service.verify(product,{accountId:'63',accountType:'user',signedTransactionInfo:'pre-refund'})).fulfilled).equal(true);
        expect(await service.resolve(product,'63','pre-refund')).include({disposition:'delivered',finishAllowed:true});
        await service.processNotification({notificationType:'REFUND',data:{environment:'Sandbox',signedTransactionInfo:'pre-refund'}});
        expect((await db('billing_purchases').first()).status).equal('refunded');
        expect(await db('billing_apple_deliveries')).length(1);
        for (let retry=0;retry<2;retry++)
          expect(await service.resolve(product,'63','pre-refund')).include({disposition:'revoked',finishAllowed:false});
      } finally {sinon.restore();await cleanup();}
    });
  });
}
