import { expect } from 'chai';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { AppleMissedPeriodDao } from '../../src/modules/apple/infrastructure/persistence/AppleMissedPeriodDao.js';

for (const client of ['sqlite','pg'] as const) {
  (client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)('Apple missed-period eligibility reads on '+client,function () {
    this.timeout(20000);
    it('bounds evidence reads across batches and preserves exact receipt and rejection checks',async()=>{
      const {first:db,cleanup}=await disposableDatabase(client,process.env.INTEGRITY_DATABASE_URL);
      try {
        const claim={productCode:'batched_evidence',environment:'sandbox' as const,chainId:'batch-chain',source:102,destination:102};
        const now=Date.now(),periods=Array.from({length:225},(_,i)=>({transaction:'period-'+i,product:'personal',
          start:now-(226-i)*300000,end:now-(225-i)*300000}));
        await db('billing_products').insert({product_code:claim.productCode,name:'Batch evidence',default_provider:'apple'});
        await db('billing_accounts').insert({id:102,product_code:claim.productCode,external_account_id:'63',external_account_type:'user'});
        await db('billing_subscriptions').insert({product_code:claim.productCode,billing_account_id:102,plan_code:'personal',provider:'apple',
          provider_environment:'sandbox',provider_subscription_id:claim.chainId,status:'expired'});
        for(let offset=0;offset<periods.length;offset+=100) await db('billing_apple_deliveries').insert(periods.slice(offset,offset+100).map(p=>({
          product_code:claim.productCode,environment:'sandbox',transaction_id:p.transaction,store_product_id:p.product,account_id:102})));
        const reads:string[]=[],observe=(q:{sql:string})=>{
          if (/^select\b/i.test(q.sql) && /billing_apple_missed_periods|billing_product_events|billing_apple_deliveries/.test(q.sql)) reads.push(q.sql);
        };
        db.on('query',observe);
        try {
          expect(await db.transaction(tx=>new AppleMissedPeriodDao(tx).eligible(claim,periods,'personal',true))).equal(true);
        } finally {db.off('query',observe);}
        expect(reads.length).at.most(6);
        const last=periods.at(-1)!;
        await db('billing_apple_deliveries').where({transaction_id:last.transaction}).update({store_product_id:'different-product'});
        expect(await db.transaction(tx=>new AppleMissedPeriodDao(tx).eligible(claim,periods,'personal',true))).equal(false);
        await db('billing_apple_deliveries').where({transaction_id:last.transaction}).update({store_product_id:last.product});
        await db('billing_apple_missed_periods').insert({product_code:claim.productCode,environment:'sandbox',chain_id:claim.chainId,
          transaction_id:last.transaction,account_id:102,status:'revoked'});
        expect(await db.transaction(tx=>new AppleMissedPeriodDao(tx).eligible(claim,periods,'personal',true))).equal(false);
        expect(await db('billing_credit_grants')).length(0);
        expect(await db('billing_plan_access_grants')).length(0);
      } finally {await cleanup();}
    });
  });
}
