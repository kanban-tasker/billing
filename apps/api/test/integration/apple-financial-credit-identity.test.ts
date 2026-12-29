import { expect } from 'chai';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { AppleRecoveryDao } from '../../src/modules/apple/infrastructure/persistence/AppleRecoveryDao.js';
import { UsageDao } from '../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { ProviderEventExecutionContextImpl } from '../../src/modules/webhooks/infrastructure/ProviderEventExecutionContextImpl.js';
import { LeaseLostError } from '../../src/modules/jobs/domain/WorkLease.js';

for (const client of ['sqlite','pg'] as const) {
  (client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)('Apple financial credit identity on '+client,function () {
    this.timeout(15000);
    for (const scenario of ['legacy','canonical with other environment','unknown environment','duplicate aliases']) {
      it(scenario+' preserves exact ownership and unused-credit restoration',async()=>{
        const {first:db,cleanup}=await disposableDatabase(client,process.env.INTEGRITY_DATABASE_URL);
        try {
          const chain={productCode:'credit_identity',environment:'sandbox' as const,chainId:'shared-chain'};
          const start=Date.now()-1000,end=new Date(Date.now()+180000),period=new Date(start).toISOString();
          const legacy='apple:'+chain.chainId+':'+period,canonical='apple:sandbox:'+chain.chainId+':'+period;
          const source=scenario === 'canonical with other environment' ? canonical : legacy;
          const metadata={revokedReason:'Apple REFUND revoked this subscription period.',revokedAmount:200,consumedAmount:50,
            expiresAtBeforeRevocation:end.toISOString(),providerEnvironment:'sandbox'};
          await db('billing_products').insert({product_code:chain.productCode,name:'Credit identity',default_provider:'apple'});
          await db('billing_accounts').insert([1,2].map(id=>({id,product_code:chain.productCode,external_account_id:String(id),external_account_type:'user'})));
          await db('billing_subscriptions').insert({product_code:chain.productCode,billing_account_id:1,plan_code:'personal',provider:'apple',
            provider_environment:'sandbox',provider_subscription_id:chain.chainId,status:'canceled',raw_provider_status:'revoked',
            current_period_start:new Date(start),current_period_end:end,metadata_json:JSON.stringify({sourceTransactionId:'sandbox:refunded'})});
          const grant={product_code:chain.productCode,meter_code:'ai_credits',grant_type:'monthly_subscription',source_provider:'apple',
            source_type:'subscription',original_amount:250,remaining_amount:0,status:'revoked',period_start:new Date(start),period_end:end};
          await db('billing_credit_grants').insert([
            {...grant,grant_id:'owner',billing_account_id:1,source_id:source,metadata_json:JSON.stringify(scenario === 'unknown environment' ?
              {...metadata,providerEnvironment:undefined} : metadata)},
            {...grant,grant_id:'other-account',billing_account_id:2,source_id:legacy,metadata_json:JSON.stringify(metadata)}
          ]);
          if (scenario === 'duplicate aliases' || scenario === 'canonical with other environment')
            await db('billing_credit_grants').insert({...grant,grant_id:'second-source',billing_account_id:1,
              source_id:scenario === 'duplicate aliases' ? canonical : legacy,
              metadata_json:JSON.stringify({...metadata,providerEnvironment:scenario === 'duplicate aliases' ? 'sandbox' : 'production'})});
          const repo=new AppleRecoveryDao(db),event={state:'reversed' as const,signedAt:Date.now(),eventId:'verified-reversal'};
          const reverse=()=>repo.applyFinancialEvent(chain,'refunded',start,event);
          if (scenario === 'unknown environment' || scenario === 'duplicate aliases') {
            expect((await reverse().catch(error=>error)).code).equal('apple_recovery_review_required');
            expect(await db('billing_apple_period_financial_events')).length(0);
            expect(await db('billing_activity_events')).length(0);
            expect((await db('billing_credit_grants').where({grant_id:'owner'}).first()).remaining_amount).satisfies((v:unknown)=>Number(v)===0);
            if (scenario === 'duplicate aliases') return;
            await db('billing_credit_grants').where({grant_id:'owner'}).update({metadata_json:JSON.stringify(metadata)});
          }
          await reverse();await reverse();
          if (scenario === 'legacy') {
            // Reproduce an earlier committed reversal that skipped its legacy allowance.
            await new UsageDao(db).revokeUnspentBySource({productCode:chain.productCode,billingAccountId:1,sourceProvider:'apple',
              sourceType:'subscription',sourceId:source,reason:'Apple REFUND revoked this subscription period.'});
            const stale={id:1234,attemptRecordId:1,row:{},lease:{token:'stale',owner:'old',expiresAt:new Date(1)},
              triggeredBy:'recovery',attempt:1,cycle:1};
            expect(await new ProviderEventExecutionContextImpl().run(stale,reverse).catch(error=>error)).instanceOf(LeaseLostError);
            expect(Number((await db('billing_credit_grants').where({grant_id:'owner'}).first()).remaining_amount)).equal(0);
            await reverse();await reverse();
          }
          const restored=await db('billing_credit_grants').where({grant_id:'owner'}).first();
          expect(Number(restored.remaining_amount)).equal(200);
          expect(Number(restored.original_amount)).equal(250);
          expect(new Date(restored.expires_at).getTime()).equal(end.getTime());
          expect(Number((await db('billing_credit_grants').where({grant_id:'other-account'}).first()).remaining_amount)).equal(0);
          if (scenario === 'canonical with other environment')
            expect(Number((await db('billing_credit_grants').where({grant_id:'second-source'}).first()).remaining_amount)).equal(0);
          expect(await db('billing_credit_grants')).length(scenario === 'canonical with other environment' ? 3 : 2);
          expect(await db('billing_activity_events').where({event_type:'apple.reversed'})).length(1);
          expect(await db('billing_account_timeline_events').where({event_type:'apple.reversed'})).length(1);
          expect(new Date((await db('billing_subscriptions').first()).current_period_end).getTime()).equal(end.getTime());
          if (scenario === 'legacy') {
            const refund={state:'revoked' as const,signedAt:event.signedAt+1000,eventId:'verified-refund'};
            const revoke=()=>repo.applyFinancialEvent(chain,'refunded',start,refund);
            await revoke();
            const missedRevocation=()=>db('billing_credit_grants').where({grant_id:'owner'}).update({status:'active',remaining_amount:200,expires_at:end});
            await missedRevocation();
            const stale={id:1234,attemptRecordId:1,row:{},lease:{token:'stale',owner:'old',expiresAt:new Date(1)},
              triggeredBy:'recovery',attempt:1,cycle:1};
            expect(await new ProviderEventExecutionContextImpl().run(stale,revoke).catch(error=>error)).instanceOf(LeaseLostError);
            expect(Number((await db('billing_credit_grants').where({grant_id:'owner'}).first()).remaining_amount)).equal(200);
            await revoke();await revoke();
            expect(Number((await db('billing_credit_grants').where({grant_id:'owner'}).first()).remaining_amount)).equal(0);
            await missedRevocation();
            await repo.applyFinancialEvent(chain,'refunded',start,{...refund,signedAt:refund.signedAt+1000});
            expect(Number((await db('billing_credit_grants').where({grant_id:'owner'}).first()).remaining_amount)).equal(0);
            expect(await db('billing_activity_events').where({event_type:'apple.revoked'})).length(1);
            expect(await db('billing_account_timeline_events').where({event_type:'apple.revoked'})).length(1);
          }
        } finally {await cleanup();}
      });
    }
  });
}
