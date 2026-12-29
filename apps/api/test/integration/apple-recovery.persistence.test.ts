import { ProviderEventExecutionContextImpl } from '../../src/modules/webhooks/infrastructure/ProviderEventExecutionContextImpl.js';
import { LeaseLostError } from '../../src/modules/jobs/domain/WorkLease.js';
import type { Knex } from 'knex';
import { lockAppleRecoveryChain } from '../../src/modules/apple/infrastructure/persistence/AppleRecoveryLock.js';
import { AppleMissedPeriodDao } from '../../src/modules/apple/infrastructure/persistence/AppleMissedPeriodDao.js';
import { expect } from 'chai';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { AppleRecoveryDao } from '../../src/modules/apple/infrastructure/persistence/AppleRecoveryDao.js';
import { ApplePeriodRevocationDao } from '../../src/modules/apple/infrastructure/persistence/ApplePeriodRevocationDao.js';
import sinon from 'sinon';

const url = process.env.INTEGRITY_DATABASE_URL;
(url ? describe : describe.skip)('PostgreSQL Apple refund read consistency',function () {
  this.timeout(15000);
  it('does not miss a refund while its legacy evidence is atomically replaced by a marker',async()=>{
    const {first,second,cleanup}=await disposableDatabase('pg',url);
    let hook:sinon.SinonStub | undefined;
    try {
      const chain={productCode:'refund_read_race',environment:'sandbox' as const,chainId:'race-chain'},start=Date.now()-1000;
      await first('billing_products').insert({product_code:chain.productCode,name:'Refund read race',default_provider:'apple'});
      await first('billing_accounts').insert({id:1,product_code:chain.productCode,external_account_id:'one',external_account_type:'user'});
      await first('billing_subscriptions').insert({product_code:chain.productCode,billing_account_id:1,plan_code:'personal',
        provider:'apple',provider_environment:'sandbox',provider_subscription_id:chain.chainId,status:'canceled',
        current_period_start:new Date(start),raw_provider_status:'revoked',metadata_json:JSON.stringify({sourceTransactionId:'sandbox:refunded'})});
      await first('billing_apple_deliveries').insert({product_code:chain.productCode,environment:'sandbox',transaction_id:'refunded',
        store_product_id:'personal',account_id:1});
      const target=Object.getPrototypeOf(first.client);
      const original=target._query;
      let interleaved=false;
      hook=sinon.stub(target,'_query').callsFake(async function(this:typeof first.client,...args:unknown[]) {
        const query=args[1] as {sql:string};
        const result=await original.apply(this,args);
        if (!interleaved && /^select\b/i.test(query.sql) && query.sql.includes('billing_apple_period_financial_events')) {
          interleaved=true;
          await second.transaction(async db=>{
            await lockAppleRecoveryChain(db,chain);
            await new ApplePeriodRevocationDao(db).preserveCurrentRefund(chain);
            await db('billing_subscriptions').update({status:'active',raw_provider_status:'active',
              current_period_start:new Date(start+300000),metadata_json:JSON.stringify({sourceTransactionId:'sandbox:new-period'})});
          });
        }
        return result;
      });
      const repo=new AppleRecoveryDao(first);
      expect(await repo.missedPeriodRevoked(chain,'refunded',start)).equal(true);
      expect(interleaved).equal(true);
      expect(await repo.delivered(chain,1,'refunded','personal')).equal(true);
      expect((await first('billing_subscriptions').first()).status).equal('active');
      expect(await first('billing_credit_grants')).length(0);
      expect(await repo.missedPeriodRevoked(chain,'refunded',start)).equal(true);
    } finally {hook?.restore();await cleanup();}
  });
});
for (const client of ['sqlite','pg'] as const) {
  (client === 'pg' && !url ? describe.skip : describe)('Legacy Apple refund preservation on '+client,function () {
    this.timeout(15000);
    it('fences marker-only fulfillment and preserves no-credit refund evidence across ownership cutover',async()=>{
      const {first:db,cleanup}=await disposableDatabase(client,url);
      try {
        const product='legacy_cutover',start=new Date(Date.now()-300000),now=new Date();
        const claim={productCode:product,environment:'sandbox' as const,chainId:'legacy-cutover',source:1,destination:2};
        await db('billing_products').insert({product_code:product,name:'Legacy cutover',default_provider:'apple'});
        await db('billing_accounts').insert([1,2].map(id=>({id,product_code:product,external_account_id:String(id),
          external_account_type:'user',deleted_at:id === 1 ? new Date(1) : null})));
        await db('billing_subscriptions').insert({product_code:product,billing_account_id:1,plan_code:'personal',provider:'apple',
          provider_environment:'sandbox',provider_subscription_id:claim.chainId,status:'canceled',raw_provider_status:'REFUND',
          current_period_start:start,metadata_json:JSON.stringify({sourceTransactionId:'sandbox:refunded'})});
        const repo=new AppleRecoveryDao(db),context=new ProviderEventExecutionContextImpl();
        const activation={transaction:'new-period',product:'personal',authorization:null,currentGrant:null,
          lifecycle:{sourceTransactionId:'sandbox:new-period',subscription:{productCode:product,billingAccountId:2,planCode:'personal',
            provider:'apple',providerEnvironment:'sandbox' as const,providerSubscriptionId:claim.chainId,status:'active',
            currentPeriodStart:now,currentPeriodEnd:new Date(now.getTime()+300000)}}};
        const stale={id:1234,attemptRecordId:1,row:{},lease:{token:'stale',owner:'old',expiresAt:new Date(1)},
          triggeredBy:'recovery',attempt:1,cycle:1};
        const rejected={...activation,transaction:'refunded',lifecycle:{...activation.lifecycle,
          subscription:{...activation.lifecycle.subscription,billingAccountId:1,currentPeriodStart:start}}};
        expect(await context.run(stale,()=>repo.fulfillSubscription(claim,1,rejected)).catch(error=>error)).instanceOf(LeaseLostError);
        expect(await db('billing_apple_missed_periods')).length(0);
        await repo.approve(claim,'fixture');await repo.reserve(claim,false,'new-period',now.getTime());
        await repo.link(claim,[],activation);
        expect((await db('billing_subscriptions').first()).billing_account_id).equal(2);
        expect(await repo.missedPeriodRevoked(claim,'refunded',start.getTime())).equal(true);
        expect(await db('billing_credit_grants')).length(0);
      } finally {await cleanup();}
    });
  });
}
(url ? describe : describe.skip)('PostgreSQL Apple recovery', function () {
  this.timeout(30000);
  it('serializes competing destinations and retains the original approved owner after a restart', async () => {
    const { first, second, cleanup } = await disposableDatabase('pg', url);
    try {
      const product = 'apple_recovery_test';
      await first('billing_products').insert({ product_code: product, name: 'Apple recovery test', default_provider: 'apple' });
      const ids = await first('billing_accounts').insert(['source', 'one', 'two'].map(external => ({
        product_code: product, external_account_id: external, external_account_type: 'user', deleted_at: external === 'source' ? new Date(1) : null
      }))).returning('id');
      const [source, one, two] = ids.map(row => Number(row.id)) as [number, number, number];
      await first('billing_subscriptions').insert({ product_code: product, plan_code: 'personal', provider: 'apple', provider_environment: 'sandbox',
        provider_subscription_id: 'synthetic', billing_account_id: source, status: 'canceled' });
      const base = { productCode: product, environment: 'sandbox' as const, chainId: 'synthetic', source };
      const repositories = [new AppleRecoveryDao(first), new AppleRecoveryDao(second)];
      const destinations = [one, two];
      const approvals = await Promise.allSettled(repositories.map((repo, index) => repo.approve({ ...base, destination: destinations[index]! }, 'test-reviewer')));
      expect(approvals.filter(result => result.status === 'fulfilled')).to.have.length(1);
      const claim = { ...base, destination: destinations[approvals.findIndex(result => result.status === 'fulfilled')]! };
      await repositories[0]!.reserve(claim, false, 'paid-period', 100);
      expect(await Promise.all(repositories.map(repo => repo.beginTokenUpdate(claim)))).to.have.members([true, false]);
      await repositories[1]!.link(claim);
      expect((await first('billing_subscriptions').where({ provider_subscription_id: 'synthetic' }).first()).billing_account_id).equal(claim.destination);
      expect((await repositories[0]!.cutover(base, claim.destination))?.suppressCredit).equal(true);
    } finally { await cleanup(); }
  });
  it('waits for an in-flight refund and rejects linking its revoked period', async () => {
    const { first, second, cleanup } = await disposableDatabase('pg', url);
    let refund: Knex.Transaction | undefined;
    let linking: Promise<PromiseSettledResult<void>[]> | undefined;
    let normal: Promise<unknown> | undefined;
    try {
      const product = 'refund_race';
      await first('billing_products').insert({product_code:product,name:'Refund race',default_provider:'apple'});
      const ids = await first('billing_accounts').insert(['source','destination'].map(external=>({
        product_code:product,external_account_id:external,external_account_type:'user',deleted_at:external === 'source' ? new Date(1) : null
      }))).returning('id');
      const claim = {productCode:product,environment:'sandbox' as const,chainId:'refund_chain',
        source:Number(ids[0]!.id),destination:Number(ids[1]!.id)};
      await first('billing_subscriptions').insert({product_code:product,plan_code:'personal',provider:'apple',
        provider_environment:'sandbox',provider_subscription_id:claim.chainId,billing_account_id:claim.source,status:'canceled'});
      const repo = new AppleRecoveryDao(first);
      await repo.reserve(claim,true,'paid',100);
      const pid = Number((await second.raw('select pg_backend_pid() as pid')).rows[0].pid);
      refund = await first.transaction();
      await lockAppleRecoveryChain(refund,claim);
      await new AppleMissedPeriodDao(refund).revoke(claim,'paid',100,true);
      linking = Promise.allSettled([new AppleRecoveryDao(second).link(claim,[{transaction:'paid',product:'personal',start:100,end:200,grant:null}])]);
      let waiting = false;
      for (let attempt=0;attempt<100 && !waiting;attempt++) {
        waiting = Boolean((await first.raw("select exists(select 1 from pg_locks where pid=? and locktype='advisory' and not granted) as waiting",[pid])).rows[0].waiting);
        if (!waiting) await new Promise(resolve=>setTimeout(resolve,10));
      }
      expect(waiting).equal(true);
      const normalPid = Number((await second.raw('select pg_backend_pid() as pid')).rows[0].pid);
      normal = new AppleRecoveryDao(second).fulfillSubscription(claim,claim.source,{transaction:'paid',product:'personal',authorization:null,
        currentGrant:{productCode:product,billingAccountId:claim.source,meterCode:'ai_credits',grantType:'monthly_subscription',amount:250},
        lifecycle:{sourceTransactionId:'sandbox:paid',subscription:{provider:'apple',providerEnvironment:'sandbox',providerSubscriptionId:claim.chainId,
          billingAccountId:claim.source,productCode:product,planCode:'personal',status:'active',
          currentPeriodStart:new Date(100),currentPeriodEnd:new Date(Date.now()+300000)}}});
      waiting = false;
      for (let attempt=0;attempt<100 && !waiting;attempt++) {
        waiting = Boolean((await first.raw("select exists(select 1 from pg_locks where pid=? and locktype='advisory' and not granted) as waiting",[normalPid])).rows[0].waiting);
        if (!waiting) await new Promise(resolve=>setTimeout(resolve,10));
      }
      expect(waiting).equal(true);
      await refund.commit();
      refund = undefined;
      const result = (await linking)[0]!;
      expect(result.status).equal('rejected');
      if (result.status === 'rejected') expect(result.reason.code).equal('apple_recovery_review_required');
      expect(await normal).include({status:'canceled',subscriptionEntitled:false,stale:true});
      expect(await first('billing_credit_grants')).length(0);
      expect(Number((await first('billing_subscriptions').first()).billing_account_id)).equal(claim.source);
      expect(await first('billing_apple_deliveries')).length(0);
    } finally {
      if (refund) await refund.rollback();
      await linking;
      await normal;
      await cleanup();
    }
  });

});

for (const client of ['sqlite','pg'] as const) {
  (client === 'pg' && !url ? describe.skip : describe)('Reviewed Apple allowance on '+client, function () {
    this.timeout(30000);
    for (const renewed of [false,true]) {
      it('preserves initial suppression; renewal='+renewed, async () => {
        const {first:db,cleanup} = await disposableDatabase(client,url);
        try {
          const product = 'review_allowance';
          await db('billing_products').insert({product_code:product,name:'Review allowance',default_provider:'apple'});
          await db('billing_accounts').insert([1,2].map(id=>({id,product_code:product,external_account_id:String(id),
            external_account_type:'user',deleted_at:id === 1 ? new Date(1) : null})));
          const start = new Date(Date.now()-1000), end = new Date(Date.now()+300000);
          const claim = {productCode:product,environment:'sandbox' as const,chainId:'review_chain',source:1,destination:2};
          await db('billing_subscriptions').insert({product_code:product,plan_code:'personal',provider:'apple',provider_environment:'sandbox',
            provider_subscription_id:claim.chainId,billing_account_id:1,status:'canceled'});
          const repo = new AppleRecoveryDao(db);
          await repo.approve(claim,'fixture-reviewer');
          await repo.reserve(claim,false,'approved-period',start.getTime()-(renewed ? 300000 : 0));
          const activation = {transaction:'current',product:'personal',authorization:null,
            currentGrant:{productCode:product,billingAccountId:2,meterCode:'ai_credits',grantType:'monthly_subscription' as const,
              amount:250,sourceProvider:'apple' as const,sourceType:'subscription',sourceId:'apple:sandbox:review_chain:'+start.toISOString(),
              periodStart:start,periodEnd:end,usePeriodEndAsExpiry:false},
            lifecycle:{sourceTransactionId:'sandbox:current',subscription:{productCode:product,billingAccountId:2,planCode:'personal',
              provider:'apple',providerEnvironment:'sandbox' as const,providerSubscriptionId:claim.chainId,status:'active',
              currentPeriodStart:start,currentPeriodEnd:end}}};
          await db('billing_subscriptions').where({provider_subscription_id:claim.chainId}).update({current_period_start:new Date(start.getTime()+1)});
          expect((await Promise.allSettled([repo.link(claim,[],activation)]))[0]!.status).equal('rejected');
          expect(await db('billing_credit_grants')).length(0);
          await db('billing_subscriptions').where({provider_subscription_id:claim.chainId}).update({current_period_start:null});
          await repo.link(claim,[],activation);
          const grants = await db('billing_credit_grants');
          expect(grants).length(renewed ? 1 : 0);
          if (renewed) expect(grants.map(g=>[Number(g.billing_account_id),Number(g.original_amount)])).deep.equal([[2,250]]);
          expect(await repo.delivered(claim,2,'current','personal')).equal(true);
          expect((await db('billing_subscriptions').first()).status).equal('active');
        } finally {await cleanup();}
      });
    }
  });
}

for (const client of ['sqlite','pg'] as const) {
  (client === 'pg' && !url ? describe.skip : describe)('Apple financial-event authority on '+client, function () {
    this.timeout(15000);
    it('fences unlinked and same-state writes from a lost provider claim', async () => {
      const {first:db,cleanup} = await disposableDatabase(client,url);
      try {
        const product = 'financial_authority';
        await db('billing_products').insert({product_code:product,name:'Financial authority',default_provider:'apple'});
        const chain = {productCode:product,environment:'sandbox' as const,chainId:'unlinked'};
        const repo = new AppleRecoveryDao(db), context = new ProviderEventExecutionContextImpl();
        const claim = {id:1234,attemptRecordId:1,row:{},lease:{token:'stale',owner:'old',expiresAt:new Date(1)},
          triggeredBy:'recovery',attempt:1,cycle:1};
        const apply = (signedAt:number) => repo.applyFinancialEvent(chain,'unlinked-period',100,
          {state:'revoked',signedAt,eventId:'verified-refund'});
        expect(await context.run(claim,()=>apply(1)).catch(e=>e)).instanceOf(LeaseLostError);
        for (const table of ['billing_apple_period_financial_events','billing_apple_missed_periods',
          'billing_account_timeline_events','billing_activity_events']) expect(await db(table)).length(0);
        await apply(1);
        expect(await db('billing_activity_events')).length(1);
        expect(await context.run(claim,()=>apply(2)).catch(e=>e)).instanceOf(LeaseLostError);
        expect(Number((await db('billing_apple_period_financial_events').first()).signed_at_ms)).equal(1);
        expect(await db('billing_account_timeline_events')).length(1);
        expect(await db('billing_activity_events')).length(1);
        expect(await db('billing_credit_grants')).length(0);
      } finally {await cleanup();}
    });
  });
}

(url ? describe : describe.skip)('PostgreSQL Apple financial recipient lock order', function () {
  this.timeout(15000);
  it('locks a deleted source before its replacement recipient during refund', async () => {
    const {first,second,cleanup} = await disposableDatabase('pg',url);
    let held: Knex.Transaction | undefined;
    let refund: Promise<void> | undefined;
    try {
      const product = 'recipient_order';
      await first('billing_products').insert({product_code:product,name:'Recipient order',default_provider:'apple'});
      await first('billing_accounts').insert([68,102].map(id=>({id,product_code:product,external_account_id:String(id),
        external_account_type:'user',deleted_at:id === 68 ? new Date(1) : null})));
      await first('billing_subscriptions').insert({billing_account_id:68,product_code:product,provider:'apple',
        provider_environment:'sandbox',provider_subscription_id:'recipient-chain',plan_code:'personal',status:'canceled'});
      await first('billing_apple_missed_periods').insert({product_code:product,environment:'sandbox',chain_id:'recipient-chain',
        transaction_id:'recipient-period',account_id:102,status:'applied'});
      held = await first.transaction();
      await held('billing_accounts').where({id:68}).forUpdate().first();
      const pid = Number((await second.raw('select pg_backend_pid() as pid')).rows[0].pid);
      refund = new AppleRecoveryDao(second).applyFinancialEvent({productCode:product,environment:'sandbox',chainId:'recipient-chain'},
        'recipient-period',100,{state:'revoked',signedAt:1,eventId:'recipient-refund'});
      let waiting = false;
      for (let attempt=0;attempt<100 && !waiting;attempt++) {
        waiting = Number((await first.raw('select cardinality(pg_blocking_pids(?)) as count',[pid])).rows[0].count)>0;
        if (!waiting) await new Promise(resolve=>setTimeout(resolve,10));
      }
      expect(waiting).equal(true);
      // A destination-first refund would retain 102 while waiting for 68 and fail here.
      await held('billing_accounts').where({id:102}).forUpdate().noWait().first();
      await held.commit(); held = undefined;
      await refund;
      expect((await first('billing_apple_missed_periods').first()).status).equal('revoked');
      expect(await first('billing_activity_events').where({billing_account_id:102,event_type:'apple.revoked'})).length(1);
      expect(await first('billing_credit_grants')).length(0);
    } finally {
      if (held) await held.rollback();
      await refund?.catch(()=>undefined);
      await cleanup();
    }
  });
});
