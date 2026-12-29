import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import { disposableDatabase } from '../../../../../integration/fixtures/disposable-database.js';
import { AppleHistoricalDeliveryDao } from '../../../../../../src/modules/apple/infrastructure/persistence/AppleHistoricalDeliveryDao.js';

describe('AppleHistoricalDeliveryDao',function(){
  this.timeout(10000);
  describe('deletedOwnerDelivered',()=>{
    for(const zone of ['America/New_York','Asia/Tokyo']) {
      for(const timing of ['before','after','same second'] as const) {
        it('reads SQLite default UTC evidence '+timing+' deletion in '+zone,async()=>{
          const previousZone=process.env.TZ;
          const {first:db,cleanup}=await disposableDatabase('sqlite');
          try {
            process.env.TZ=zone;
            expect(new Date('2026-11-08T12:00:00Z').getTimezoneOffset()).equal(zone==='America/New_York' ? 300 : -540);
            const now=Date.now(),start=now-3*86400000,end=start+86400000;
            const chain={productCode:'completion_utc',environment:'sandbox' as const,chainId:'old-chain'};
            const period={transaction:'served-period',product:'personal',start,end};
            await db('billing_products').insert({product_code:chain.productCode,name:'UTC fixture'});
            await db('billing_accounts').insert([1,2].map(id=>({id,product_code:chain.productCode,
              external_account_id:String(id),external_account_type:'user'})));
            await db('billing_subscriptions').insert({product_code:chain.productCode,billing_account_id:1,plan_code:'personal',
              provider:'apple',provider_environment:chain.environment,provider_subscription_id:chain.chainId,status:'canceled'});
            await db('billing_product_events').insert({product_code:chain.productCode,billing_account_id:1,external_account_id:'1',
              event_id:randomUUID(),event_type:'subscription.activated',idempotency_key:'prior-activation',occurred_at:new Date(start),
              source_provider:'apple',source_resource_type:'transaction',source_resource_id:'sandbox:'+period.transaction,
              payload_json:JSON.stringify({activationTransactionId:period.transaction,subscriptionId:chain.chainId,planCode:'personal',
                status:'active',currentPeriodStart:new Date(start).toISOString(),currentPeriodEnd:new Date(end).toISOString()})});
            await db('billing_credit_grants').insert({product_code:chain.productCode,billing_account_id:1,meter_code:'ai_credits',
              grant_type:'monthly_subscription',source_provider:'apple',source_type:'subscription',
              source_id:'apple:sandbox:'+chain.chainId+':'+new Date(start).toISOString(),grant_id:'served-allowance',
              original_amount:250,remaining_amount:250,status:'active',period_start:new Date(start),period_end:new Date(end)});
            const grant=await db('billing_credit_grants').first('created_at');
            expect(grant.created_at).a('string').and.match(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
            if(timing==='before') await new Promise(resolve=>setTimeout(resolve,1000));
            if(timing==='same second') await db('billing_product_events').update({created_at:new Date(now-60000)});
            const deletedAt=timing==='same second' ? Date.parse(grant.created_at.replace(' ','T')+'Z')+250 :
              Date.now()-(timing==='before' ? 0 : 60000);
            await db('billing_accounts').where({id:1}).update({deleted_at:new Date(deletedAt)});
            const tables=['billing_accounts','billing_subscriptions','billing_product_events','billing_credit_grants','billing_apple_deliveries'];
            const snapshot=()=>Promise.all(tables.map(table=>db(table).select('*')));
            const before=await snapshot(),writes:string[]=[];
            db.on('query',(query:{sql:string})=>{if(/^\s*(insert|update|delete|replace|merge|create|alter|drop)\b/i.test(query.sql)) writes.push(query.sql);});
            const dao=new AppleHistoricalDeliveryDao(db);
            expect(await dao.deletedOwnerDelivered(chain,2,period,'personal')).equal(timing==='before');
            expect(await dao.deletedOwnerDelivered(chain,2,period,'personal')).equal(timing==='before');
            expect(await snapshot()).deep.equal(before);
            expect(writes).deep.equal([]);
          } finally {
            if(previousZone===undefined) delete process.env.TZ;else process.env.TZ=previousZone;
            await cleanup();
          }
        });
      }
    }
  });
});
