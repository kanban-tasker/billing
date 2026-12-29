import { expect } from 'chai';
import sinon from 'sinon';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { UsageDao } from '../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { WorkLeaseDao } from '../../src/modules/jobs/infrastructure/persistence/WorkLeaseDao.js';
import { LeaseLostError } from '../../src/modules/jobs/domain/WorkLease.js';

for (const client of ['sqlite','pg'] as const) {
  (client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)('Replacement included-credit allowance on '+client,function () {
    this.timeout(15000);
    for(const scenario of ['owned allowance','foreign allowance','foreign access','revoked allowance','expired access','deleted account','lost authority']) {
      it(scenario+' retains account boundaries and never refills credits',async()=>{
        const {first:db,cleanup}=await disposableDatabase(client,process.env.INTEGRITY_DATABASE_URL);
        let fence:sinon.SinonStub | undefined;
        try {
          const product='replacement_allowance',now=Date.now(),end=new Date(now+300000);
          await db('billing_products').insert({product_code:product,name:'Replacement allowance',default_provider:'stripe'});
          await db('billing_accounts').insert([1,2].map(id=>({id,product_code:product,external_account_id:String(id),external_account_type:'user',
            deleted_at:scenario==='deleted account' && id===1 ? new Date(now) : null})));
          await db('billing_plan_access_grants').insert({id:1,product_code:product,billing_account_id:scenario==='foreign access' ? 2 : 1,
            plan_code:'personal',grant_type:'support',status:'active',starts_at:new Date(now-1000),
            expires_at:scenario==='expired access' ? new Date(now-1) : end,reason_code:'missed_subscription_period',
            idempotency_key:'replacement',created_by_subject:'fixture'});
          await db('billing_credit_grants').insert({id:1,grant_id:'existing-allowance',product_code:product,
            billing_account_id:scenario==='foreign allowance' ? 2 : 1,meter_code:'ai_credits',grant_type:'monthly_subscription',
            source_provider:'stripe',source_type:'subscription',source_id:'stripe:default:subscription:old-period',
            original_amount:250,remaining_amount:200,status:scenario==='revoked allowance' ? 'revoked' : 'expired',
            period_start:new Date(now-600000),period_end:new Date(now-300000),expires_at:new Date(now-300000),metadata_json:'{}'});
          const before=await db('billing_credit_grants').first();
          if(scenario==='lost authority') {
            fence=sinon.stub(WorkLeaseDao.prototype,'assertExecutionAuthority').resolves();
            fence.onSecondCall().rejects(new LeaseLostError());
          }
          const result=await new UsageDao(db).rescheduleIncludedCreditAllowance({productCode:product,billingAccountId:1,
            grantId:1,replacementAccessGrantId:1}).then(()=>null,error=>error);
          if(scenario!=='owned allowance') {
            expect(result).instanceOf(Error);
            expect(await db('billing_credit_grants').first()).deep.equal(before);
            return;
          }
          expect(result).equal(null);
          const after=await db('billing_credit_grants').first();
          expect(after.grant_id).equal(before.grant_id);
          expect(Number(after.original_amount)).equal(250);
          expect(Number(after.remaining_amount)).equal(200);
          expect(after.source_id).equal(before.source_id);
          expect(new Date(after.expires_at).getTime()).equal(end.getTime());
          expect(await new UsageDao(db).available(product,1,'ai_credits')).equal(200);
          expect(await db('billing_credit_grants')).length(1);
        } finally {fence?.restore();await cleanup();}
      });
    }
  });
}
