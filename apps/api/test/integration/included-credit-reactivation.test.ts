import { expect } from 'chai';
import sinon from 'sinon';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { UsageDao } from '../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { WorkLeaseDao } from '../../src/modules/jobs/infrastructure/persistence/WorkLeaseDao.js';
import { LeaseLostError } from '../../src/modules/jobs/domain/WorkLease.js';
import { includedCreditRolloverMetadata } from '../../src/modules/usage/domain/IncludedCreditRolloverPolicy.js';

for (const client of ['sqlite','pg'] as const) {
  (client==='pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)('Current included-credit reactivation on '+client,function () {
    this.timeout(15000);
    for(const scenario of ['current allowance','rollover allowance','foreign allowance','other environment','older period','future period',
      'real expiry','period expiry','revoked allowance','inactive subscription','deleted account','lost authority']) {
      it(scenario+' reactivates only verified current rights without refilling or extending',async()=>{
        const {first:db,cleanup}=await disposableDatabase(client,process.env.INTEGRITY_DATABASE_URL);
        let fence:sinon.SinonStub | undefined;
        try {
          const product='current_allowance',now=Date.now(),start=new Date(now+(scenario==='future period' ? 60000 : -60000)),end=new Date(now+300000);
          await db('billing_products').insert({product_code:product,name:'Current allowance',default_provider:'stripe'});
          await db('billing_accounts').insert([1,2].map(id=>({id,product_code:product,external_account_id:String(id),external_account_type:'user',
            deleted_at:scenario==='deleted account' && id===1 ? new Date(now) : null})));
          await db('billing_subscriptions').insert({id:1,product_code:product,billing_account_id:1,plan_code:'personal',provider:'stripe',
            provider_environment:'sandbox',provider_subscription_id:'subscription',status:scenario==='inactive subscription' ? 'canceled' : 'active',
            current_period_start:start,current_period_end:end});
          const grantStart=scenario==='older period' ? new Date(start.getTime()-600000) : start;
          await db('billing_credit_grants').insert({id:1,grant_id:'retained',product_code:product,
            billing_account_id:scenario==='foreign allowance' ? 2 : 1,meter_code:'ai_credits',grant_type:'monthly_subscription',source_provider:'stripe',
            source_type:'subscription',source_id:'stripe:'+(scenario==='other environment' ? 'production' : 'sandbox')+':subscription:'+grantStart.toISOString(),
            original_amount:250,remaining_amount:200,status:scenario==='revoked allowance' ? 'revoked' : 'expired',period_start:grantStart,
            period_end:scenario==='period expiry' ? new Date(now-1) : end,
            expires_at:scenario==='rollover allowance' ? null : scenario==='real expiry' ? new Date(now-1) : end,
            metadata_json:JSON.stringify(includedCreditRolloverMetadata(scenario==='rollover allowance'))});
          const before=await db('billing_credit_grants').first();
          if(scenario==='lost authority') {
            fence=sinon.stub(WorkLeaseDao.prototype,'assertExecutionAuthority').resolves();
            fence.onSecondCall().rejects(new LeaseLostError());
          }
          const input={productCode:product,billingAccountId:1,grantId:1,billingSubscriptionId:1};
          const result=await new UsageDao(db).reactivateIncludedCreditAllowance(input).then(()=>null,error=>error);
          if(['real expiry','period expiry'].includes(scenario)) {
            expect(result).equal(null);
            expect(await db('billing_credit_grants').first()).deep.equal(before);
            return;
          }
          if(!['current allowance','rollover allowance'].includes(scenario)) {
            expect(result).instanceOf(Error);
            expect(await db('billing_credit_grants').first()).deep.equal(before);
            return;
          }
          expect(result).equal(null);
          await new UsageDao(db).reactivateIncludedCreditAllowance(input);
          const after=await db('billing_credit_grants').first();
          expect({...after,status:before.status,updated_at:before.updated_at}).deep.equal(before);
          expect(after.status).equal('active');
          expect(await new UsageDao(db).available(product,1,'ai_credits')).equal(200);
          expect(await db('billing_credit_grants')).length(1);
        } finally {fence?.restore();await cleanup();}
      });
    }
  });
}
