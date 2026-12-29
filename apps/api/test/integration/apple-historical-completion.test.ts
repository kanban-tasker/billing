import { expect } from 'chai';
import sinon from 'sinon';
import { randomUUID } from 'node:crypto';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { createContainer } from '../../src/di/inversify.config.js';
import { TYPES } from '../../src/di/types.js';
import type { AppleTransactionService } from '../../src/modules/apple/application/AppleTransactionService.js';
import { AppleProviderAdapter } from '../../src/modules/providers/infrastructure/apple/AppleProviderAdapter.js';
import { ProductEventDao } from '../../src/modules/product-events/infrastructure/persistence/ProductEventDao.js';

const scenarios = ['legacy','legacy production','receipt','receipt production','receipt foreign account','receipt wrong product','receipt other environment','receipt conflicting owner',
  'spent legacy','expired legacy','missing activation','missing grant','revoked grant','partial grant period','recovered chain','competing chain owner',
  'live owner','pending source deletion','pending destination deletion','deleted destination','wrong environment',
  'wrong transaction','wrong plan','foreign grant','ambiguous aliases','revoked','family shared','active period',
  'active chain','unknown chain','post-deletion purchase','post-deletion evidence','partial activation','zero price','nonfinite price',
  'conflicting activation owner'] as const;

for (const client of ['sqlite','pg'] as const) {
  (client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)('Deleted-owner historical completion on '+client,function () {
    this.timeout(15000);
    for (const scenario of scenarios) {
      it(scenario+' acknowledges only exact prior fulfillment and never changes benefits or ownership',async()=>{
        const {first:db,cleanup}=await disposableDatabase(client,process.env.INTEGRITY_DATABASE_URL);
        try {
          const product='historical_completion',chain='previous-chain',now=Date.now(),start=now-900000,end=start+300000;
          const environment=scenario.endsWith('production') ? 'production' as const : 'sandbox' as const;
          const deletedAt=new Date(now-300000),beforeDeletion=new Date(now-400000),afterDeletion=new Date(now-200000);
          await db('billing_products').insert({product_code:product,name:'Historical completion',default_provider:'apple'});
          await db('billing_accounts').insert([12,105,106].map(id=>({id,product_code:product,external_account_id:id===105 ? '41' : String(id),
            external_account_type:'user',deleted_at:id===12 && scenario!=='live owner' || id===105 && scenario==='deleted destination' ? deletedAt : null,
            deletion_requested_at:id===12 && scenario==='pending source deletion' || id===105 && scenario==='pending destination deletion' ? deletedAt : null})));
          await db('billing_apple_account_links').insert({billing_account_id:105,product_code:product,provider_environment:environment,
            bundle_id:'bundle',app_account_token:randomUUID()});
          await db('billing_subscriptions').insert({product_code:product,billing_account_id:12,plan_code:'personal',provider:'apple',
            provider_environment:environment,provider_subscription_id:chain,status:'canceled',current_period_start:new Date(start),current_period_end:new Date(end)});
          if(scenario==='recovered chain' || scenario==='competing chain owner')
            await db('billing_subscriptions').where({product_code:product}).update({billing_account_id:scenario==='recovered chain' ? 105 : 106});
          const transaction={transactionId:'served-period',originalTransactionId:chain,productId:'personal',type:'Auto-Renewable Subscription',
            purchaseDate:scenario==='post-deletion purchase' ? afterDeletion.getTime() : start,
            expiresDate:scenario==='active period' ? now+300000 : scenario==='post-deletion purchase' ? now-100000 : end,appAccountToken:randomUUID(),
            inAppOwnershipType:scenario==='family shared' ? 'FAMILY_SHARED' : 'PURCHASED',
            price:scenario==='zero price' ? 0 : scenario==='nonfinite price' ? Infinity : 7990};
          if(scenario!=='missing activation' && !scenario.startsWith('receipt')) await new ProductEventDao(db).insertEventWithDeliveries({
            productCode:product,billingAccountId:12,eventType:'subscription.activated',idempotencyKey:'prior-activation',
            source:{provider:'apple',resourceType:'transaction',resourceId:(scenario==='wrong environment' ? 'production' : environment)+':'+
              (scenario==='wrong transaction' ? 'unrelated-period' : transaction.transactionId)},
            payload:{activationTransactionId:transaction.transactionId,subscriptionId:chain,planCode:scenario==='wrong plan' ? 'other' : 'personal',
              status:'active',currentPeriodStart:new Date(transaction.purchaseDate).toISOString(),
              currentPeriodEnd:new Date(scenario==='partial activation' ? end-1000 : transaction.expiresDate).toISOString()}},[],5);
          await db('billing_product_events').where({product_code:product}).update({created_at:scenario==='post-deletion evidence' ? afterDeletion : beforeDeletion});
          if(scenario==='conflicting activation owner') {
            const activation=await db('billing_product_events').where({product_code:product}).first();
            const {id:_,...conflict}=activation;
            await db('billing_product_events').insert({...conflict,event_id:randomUUID(),billing_account_id:106,idempotency_key:'competing-activation'});
          }
          const grant={product_code:product,billing_account_id:scenario==='foreign grant' ? 106 : 12,meter_code:'ai_credits',
            grant_type:'monthly_subscription',source_provider:'apple',source_type:'subscription',
            source_id:'apple:'+environment+':'+chain+':'+new Date(transaction.purchaseDate).toISOString(),grant_id:'prior-allowance',
            original_amount:250,remaining_amount:scenario==='spent legacy' ? 0 : 250,
            status:scenario==='expired legacy' ? 'expired' : scenario==='revoked grant' ? 'revoked' : 'active',
            period_start:new Date(transaction.purchaseDate),period_end:new Date(transaction.expiresDate-(scenario==='partial grant period' ? 1000 : 0)),
            created_at:scenario==='post-deletion evidence' ? afterDeletion : beforeDeletion};
          if(scenario!=='missing grant' && !scenario.startsWith('receipt')) await db('billing_credit_grants').insert(grant);
          if(scenario==='ambiguous aliases') await db('billing_credit_grants').insert({...grant,grant_id:'duplicate-allowance',
            source_id:'apple:'+chain+':'+new Date(transaction.purchaseDate).toISOString(),metadata_json:JSON.stringify({providerEnvironment:'sandbox'})});
          if(scenario.startsWith('receipt')) await db('billing_apple_deliveries').insert({product_code:product,
            environment:scenario==='receipt other environment' ? 'production' : environment,transaction_id:transaction.transactionId,
            account_id:scenario==='receipt foreign account' ? 106 : 12,
            store_product_id:scenario==='receipt wrong product' ? 'other-product' : transaction.productId});
          if(scenario==='receipt conflicting owner') await db('billing_apple_deliveries').insert({product_code:product,environment:'sandbox',
            transaction_id:transaction.transactionId,account_id:106,store_product_id:transaction.productId});
          if(scenario==='revoked') await db('billing_apple_period_financial_events').insert({product_code:product,environment:'sandbox',
            chain_id:chain,transaction_id:transaction.transactionId,state:'revoked',signed_at_ms:now});
          const apple=new AppleProviderAdapter(),verified={transaction,signedTransactionInfo:'verified-exact-period',providerEnvironment:environment};
          sinon.stub(apple,'verifySignedTransaction').resolves(verified);
          sinon.stub(apple,'currentSubscription').resolves({status:scenario==='active chain' ? 1 : scenario==='unknown chain' ? 0 : 2,verified});
          const setToken=sinon.stub(apple,'setSubscriptionToken');
          const container=createContainer();
          for(const [id,value] of [[TYPES.Knex,db],[TYPES.BillingProviderRegistry,{getProvider:()=>apple}],
            [TYPES.ProviderMappingRepository,{findActiveByProviderPrice:async()=>({productCode:product,planCode:'personal'})}],
            [TYPES.ReviewAccessOptions,{apple:{bundleId:'bundle',verificationMode:environment,recoveryEnvironment:'disabled'},testPurchaseAuthorizationMode:'disabled'}]] as const) {
            await container.unbind(id);container.bind(id).toConstantValue(value);
          }
          const tables=['billing_accounts','billing_apple_account_links','billing_subscriptions','billing_credit_grants',
            'billing_apple_deliveries','billing_product_events','billing_apple_missed_periods','billing_apple_recoveries',
            'billing_activity_events','billing_account_timeline_events','billing_plan_access_grants'];
          const snapshot=async()=>Promise.all(tables.map(table=>db(table).select('*')));
          const before=await snapshot(),service=container.get<AppleTransactionService>(TYPES.AppleTransactionService),writes:string[]=[],locks:string[]=[];
          db.on('query',(query:{sql:string})=>{
            if(/^\s*(insert|update|delete|replace|merge|create|alter|drop)\b/i.test(query.sql)) writes.push(query.sql);
            if(/pg_advisory/i.test(query.sql)) locks.push(query.sql);
          });
          const positive=['legacy','legacy production','receipt','receipt production','spent legacy','expired legacy','recovered chain'].includes(scenario);
          for(let retry=0;retry<2;retry++) {
            const result=await service.resolve(product,'41','verified-exact-period').catch((error:unknown)=>error);
            if(scenario==='ambiguous aliases') expect(result).property('code','apple_recovery_review_required');
            else {
              expect(result).include({finishAllowed:positive,accountScope:'41',transactionId:transaction.transactionId,environment});
              if(positive) expect(result).include({version:1,disposition:'historical_delivery_acknowledged',subscriptionState:'expired'});
              expect(JSON.stringify(result)).not.contain('105').and.not.contain('billingAccountId').and.not.contain('appAccountToken');
            }
          }
          expect(await snapshot()).deep.equal(before);
          expect(writes).deep.equal([]);
          expect(locks).deep.equal([]);
          expect(setToken.called).equal(false);
        } finally {sinon.restore();await cleanup();}
      });
    }
  });
}
