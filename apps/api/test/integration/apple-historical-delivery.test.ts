import { expect } from 'chai';
import sinon from 'sinon';
import { randomUUID } from 'node:crypto';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { createContainer } from '../../src/di/inversify.config.js';
import { TYPES } from '../../src/di/types.js';
import type { AppleTransactionService } from '../../src/modules/apple/application/AppleTransactionService.js';
import { AppleProviderAdapter } from '../../src/modules/providers/infrastructure/apple/AppleProviderAdapter.js';
import { ProductEventDao } from '../../src/modules/product-events/infrastructure/persistence/ProductEventDao.js';

for (const client of ['sqlite','pg'] as const) {
  (client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)('Historical Apple delivery on '+client,function () {
    this.timeout(15000);
    for (const scenario of ['legacy','spent legacy','other account','other environment','missing activation','refunded','ambiguous environment','duplicate aliases']) {
      it(scenario+' acknowledges only proven delivery without issuing benefits',async()=>{
        const {first:db,cleanup}=await disposableDatabase(client,process.env.INTEGRITY_DATABASE_URL);
        try {
          const product='historical_delivery',chain='historical-chain',token=randomUUID();
          const start=Date.now()-600000,end=start+300000,period=new Date(start).toISOString();
          await db('billing_products').insert({product_code:product,name:'Historical delivery',default_provider:'apple'});
          await db('billing_accounts').insert([102,103].map(id=>({id,product_code:product,external_account_id:String(id),external_account_type:'user'})));
          await db('billing_apple_account_links').insert({billing_account_id:102,product_code:product,
            provider_environment:'sandbox',bundle_id:'bundle',app_account_token:token});
          await db('billing_subscriptions').insert({product_code:product,billing_account_id:102,plan_code:'personal',provider:'apple',
            provider_environment:'sandbox',provider_subscription_id:chain,status:'expired',current_period_start:new Date(start),current_period_end:new Date(end)});
          const transaction={transactionId:'old-paid',originalTransactionId:chain,productId:'personal',type:'Auto-Renewable Subscription' as const,
            purchaseDate:start,expiresDate:end,appAccountToken:token,inAppOwnershipType:'PURCHASED' as const};
          if (scenario !== 'missing activation') await new ProductEventDao(db).insertEventWithDeliveries({productCode:product,billingAccountId:102,
            eventType:'subscription.activated',idempotencyKey:'historical-activation',source:{provider:'apple',resourceType:'transaction',resourceId:'sandbox:old-paid'},
            payload:{activationTransactionId:'old-paid',subscriptionId:chain,planCode:'personal',status:'active',currentPeriodStart:period,
              currentPeriodEnd:new Date(end).toISOString()}},[],5);
          const grant={product_code:product,billing_account_id:scenario === 'other account' ? 103 : 102,meter_code:'ai_credits',
            grant_type:'monthly_subscription',source_provider:'apple',source_type:'subscription',source_id:'apple:'+chain+':'+period,
            original_amount:250,remaining_amount:scenario === 'spent legacy' ? 0 : 250,status:'active',period_start:new Date(start),period_end:new Date(end),
            metadata_json:JSON.stringify(scenario === 'ambiguous environment' ? {} : {providerEnvironment:scenario === 'other environment' ? 'production' : 'sandbox'})};
          await db('billing_credit_grants').insert({...grant,grant_id:'legacy'});
          if (scenario === 'duplicate aliases') await db('billing_credit_grants').insert({...grant,grant_id:'canonical',source_id:'apple:sandbox:'+chain+':'+period});
          if (scenario === 'refunded') await db('billing_apple_period_financial_events').insert({product_code:product,environment:'sandbox',
            chain_id:chain,transaction_id:'old-paid',state:'revoked',signed_at_ms:Date.now()});
          const apple=new AppleProviderAdapter(),verified={transaction,signedTransactionInfo:'verified-historical',providerEnvironment:'sandbox' as const};
          sinon.stub(apple,'verifySignedTransaction').resolves(verified);
          const status=sinon.stub(apple,'currentSubscription').resolves({status:2,verified});
          const container=createContainer();
          for (const [id,value] of [
            [TYPES.Knex,db],[TYPES.BillingProviderRegistry,{getProvider:()=>apple}],
            [TYPES.ProviderMappingRepository,{findActiveByProviderPrice:async()=>({productCode:product,planCode:'personal'})}],
            [TYPES.ReviewAccessOptions,{apple:{bundleId:'bundle',verificationMode:'sandbox',recoveryEnvironment:'disabled'},testPurchaseAuthorizationMode:'disabled'}]
          ] as const) {await container.unbind(id);container.bind(id).toConstantValue(value);}
          const service=container.get<AppleTransactionService>(TYPES.AppleTransactionService);
          const before=await db('billing_credit_grants').orderBy('id');
          for (let retry=0;retry<2;retry++) {
            const resolution=service.resolve(product,'102','verified-historical');
            if (scenario === 'ambiguous environment' || scenario === 'duplicate aliases')
              expect((await resolution.catch(error=>error)).code).equal('apple_recovery_review_required');
            else expect(await resolution).include({finishAllowed:scenario === 'legacy' || scenario === 'spent legacy',
              disposition:scenario === 'refunded' ? 'revoked' : scenario === 'legacy' || scenario === 'spent legacy' ? 'expired_previously_delivered' : 'expired_delivery_unconfirmed'});
          }
          if (scenario === 'legacy' || scenario === 'spent legacy') expect(status.called).equal(false);
          expect(await db('billing_credit_grants').orderBy('id')).deep.equal(before);
          for (const table of ['billing_apple_deliveries','billing_activity_events','billing_account_timeline_events','billing_apple_recoveries'])
            expect(await db(table)).length(0);
          expect((await db('billing_subscriptions').first()).status).equal('expired');
        } finally {sinon.restore();await cleanup();}
      });
    }
  });
}
