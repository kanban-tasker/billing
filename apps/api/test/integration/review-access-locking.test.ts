import { expect } from 'chai';
import type { Knex } from 'knex';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { ReviewAccessDao } from '../../src/modules/review-access/infrastructure/persistence/ReviewAccessDao.js';
import { AppleRecoveryDao } from '../../src/modules/apple/infrastructure/persistence/AppleRecoveryDao.js';

const url = process.env.INTEGRITY_DATABASE_URL;
(url ? describe : describe.skip)('PostgreSQL test-purchase lock ordering', function () {
  this.timeout(15000);
  for (const action of ['authorize','finalize'] as const) {
    it('locks the account before '+action+' so atomic fulfillment cannot deadlock', async () => {
      const {first,second,cleanup} = await disposableDatabase('pg',url);
      let fulfillment: Knex.Transaction | undefined;
      let contender: Promise<unknown> | undefined;
      try {
        const product = 'test_lock_order';
        await first('billing_products').insert({product_code:product,name:'Lock ordering',default_provider:'apple'});
        const [account] = await first('billing_accounts').insert({product_code:product,external_account_id:'synthetic',
          external_account_type:'user'}).returning('id');
        const id = Number(account!.id), start = new Date(Date.now()-1000), end = new Date(Date.now()+300000);
        const [authorization] = await first('billing_test_purchase_authorizations').insert({billing_account_id:id,
          product_code:product,provider:'apple',provider_environment:'sandbox',provider_product_id:'personal',
          purchase_kind:'subscription',valid_from:new Date(Date.now()-60000),expires_at:end,status:'active',
          max_distinct_transactions:2,batch_id:'lock-order',reason_code:'synthetic',idempotency_key:'lock-order',
          created_by_subject:'fixture'}).returning('id');
        const request = {billingAccountId:id,productCode:product,provider:'apple' as const,providerEnvironment:'sandbox' as const,
          providerProductId:'personal',purchaseKind:'subscription' as const,providerTransactionKey:'existing-purchase'};
        const consumption = await new ReviewAccessDao(first).authorizeAndRecordTestPurchase(request);
        const [subscription] = await first('billing_subscriptions').insert({billing_account_id:id,product_code:product,
          provider:'apple',provider_environment:'sandbox',provider_subscription_id:'chain',plan_code:'personal',status:'canceled'}).returning('id');
        const finalize = {...request,consumptionId:consumption.consumptionId!,fulfillment:{kind:'subscription' as const,
          internalId:Number(subscription!.id),providerResourceId:'chain'}};
        fulfillment = await first.transaction();
        await fulfillment('billing_accounts').where({id}).forUpdate().first();
        const pid = Number((await second.raw('select pg_backend_pid() as pid')).rows[0].pid);
        const review = new ReviewAccessDao(second);
        contender = action === 'authorize'
          ? review.authorizeAndRecordTestPurchase({...request,providerTransactionKey:'concurrent-purchase'})
          : review.finalizeTestPurchaseConsumption(finalize);
        let waiting = false;
        for (let attempt=0;attempt<100 && !waiting;attempt++) {
          waiting = Number((await first.raw('select cardinality(pg_blocking_pids(?)) as count',[pid])).rows[0].count) > 0;
          if (!waiting) await new Promise(resolve=>setTimeout(resolve,10));
        }
        expect(waiting,'the contender must wait at the account, not retain downstream locks').equal(true);
        // Before the fix authorization retained this row while its account FK insert waited,
        // causing account -> authorization -> account deadlock in fulfillment.
        await fulfillment('billing_test_purchase_authorizations').where({id:authorization!.id}).forUpdate().noWait().first();
        await fulfillment('billing_test_purchase_consumptions').where({id:consumption.consumptionId}).forUpdate().noWait().first();
        await new AppleRecoveryDao(fulfillment).fulfillSubscription({productCode:product,environment:'sandbox',chainId:'chain'},id,{
          transaction:'paid',product:'personal',authorization:{...request,consumptionId:consumption.consumptionId!},
          currentGrant:{productCode:product,billingAccountId:id,meterCode:'ai_credits',grantType:'monthly_subscription',amount:250,
            sourceProvider:'apple',sourceType:'subscription',sourceId:'apple:sandbox:chain:'+start.toISOString(),
            periodStart:start,periodEnd:end,usePeriodEndAsExpiry:false},
          lifecycle:{sourceTransactionId:'sandbox:paid',subscription:{provider:'apple',providerEnvironment:'sandbox',
            providerSubscriptionId:'chain',billingAccountId:id,productCode:product,planCode:'personal',status:'active',
            currentPeriodStart:start,currentPeriodEnd:end}}});
        await fulfillment.commit(); fulfillment = undefined;
        const result = await contender;
        if (action === 'authorize') expect(result).include({authorized:true,alreadyConsumed:false});
        else expect(result).equal('already_linked');
        expect(await first('billing_credit_grants')).length(1);
        expect(await first('billing_apple_deliveries')).length(1);
        expect((await first('billing_test_purchase_consumptions').where({id:consumption.consumptionId}).first()).subscription_id)
          .equal(Number(subscription!.id));
      } finally {
        if (fulfillment) await fulfillment.rollback();
        await contender?.catch(()=>undefined);
        await cleanup();
      }
    });
  }
});
