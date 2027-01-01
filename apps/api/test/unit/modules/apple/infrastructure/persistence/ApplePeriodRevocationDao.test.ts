import { expect } from 'chai';
import { disposableDatabase } from '../../../../../integration/fixtures/disposable-database.js';
import { ApplePeriodRevocationDao } from '../../../../../../src/modules/apple/infrastructure/persistence/ApplePeriodRevocationDao.js';

describe('ApplePeriodRevocationDao', () => {
  describe('revoked', () => {
    it('isolates legacy refund evidence by product, environment and exact paid period, while honoring verified reversal', async () => {
      const {first:db,cleanup}=await disposableDatabase('sqlite');
      try {
        const chain={productCode:'legacy_guard',environment:'sandbox' as const,chainId:'old-chain'},start=Date.now()-1000;
        await db('billing_products').insert({product_code:chain.productCode,name:'Legacy guard',default_provider:'apple'});
        await db('billing_accounts').insert({id:1,product_code:chain.productCode,external_account_id:'one',external_account_type:'user'});
        await db('billing_subscriptions').insert({billing_account_id:1,product_code:chain.productCode,plan_code:'personal',
          provider:'apple',provider_environment:'sandbox',provider_subscription_id:chain.chainId,status:'canceled',
          raw_provider_status:'EXPIRED',current_period_start:new Date(start)});
        const dao=new ApplePeriodRevocationDao(db);
        expect(await dao.revoked(chain,'old',start)).equal(false);
        for (const reason of ['REFUND','REVOKE','revoked']) {
          await db('billing_subscriptions').update({raw_provider_status:reason});
          expect(await dao.revoked(chain,'old',start)).equal(true);
        }
        expect(await dao.revoked(chain,'old',start-1)).equal(false);
        expect(await dao.revoked({...chain,environment:'production'},'old',start)).equal(false);
        expect(await dao.revoked({...chain,productCode:'other'},'old',start)).equal(false);
        await db('billing_subscriptions').update({raw_provider_status:'EXPIRED'});
        const grant={grant_id:'legacy-refund',product_code:chain.productCode,billing_account_id:1,meter_code:'ai_credits',
          grant_type:'monthly_subscription',source_provider:'apple',source_type:'subscription',
          source_id:'apple:'+chain.chainId+':'+new Date(start).toISOString(),original_amount:250,remaining_amount:0,status:'revoked'};
        await db('billing_credit_grants').insert({...grant,metadata_json:JSON.stringify({providerEnvironment:'sandbox',revokedReason:'Account deleted'})});
        expect(await dao.revoked(chain,'old',start)).equal(false);
        await db('billing_credit_grants').update({metadata_json:JSON.stringify({providerEnvironment:'sandbox',revokedReason:'Apple REFUND revoked this subscription period.'})});
        expect(await dao.revoked(chain,'old',start)).equal(true);
        expect(await dao.revoked({...chain,environment:'production'},'old',start)).equal(false);
        await db('billing_apple_period_financial_events').insert({product_code:chain.productCode,environment:'sandbox',
          transaction_id:'old',chain_id:chain.chainId,state:'reversed',signed_at_ms:Date.now()});
        expect(await dao.revoked(chain,'old',start)).equal(false);
      } finally {await cleanup();}
    });
  });
  for (const client of ['sqlite', 'pg'] as const) {
    const suite = client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe;
    suite(`revokedInSnapshot (${client})`, () => {
      let creating: ReturnType<typeof disposableDatabase>;

      beforeEach(function () {
        // Migrate outside the assertion deadline. Keep the promise so even a late setup can be cleaned up.
        this.timeout(15_000);
        creating = disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
        return creating;
      });

      afterEach(async function () {
        this.timeout(15_000);
        const [result] = await Promise.allSettled([creating]);
        if (result.status === 'fulfilled') await result.value.cleanup();
      });

      it('keeps snapshot reads non-locking and mutation reads locked on ' + client, async () => {
        const { first: db } = await creating;
        const chain = { productCode: 'snapshot_refund', environment: 'sandbox' as const, chainId: 'chain' };
        const queries: string[] = [];
        expect(await new ApplePeriodRevocationDao(db).revokedInSnapshot(chain, 'period').catch(error => error))
          .instanceOf(Error).property('message', 'Snapshot revocation reads require an existing transaction.');
        await db.transaction(async tx => {
          const listener = (query: { sql: string }) => queries.push(query.sql);
          db.on('query', listener);
          try {
            const dao = new ApplePeriodRevocationDao(tx);
            expect(await dao.revokedInSnapshot(chain, 'period', Date.now())).equal(false);
            expect(queries.filter(sql => /pg_advisory/i.test(sql))).length(0);
            queries.length = 0;
            expect(await dao.revoked(chain, 'period', Date.now())).equal(false);
            expect(queries.filter(sql => /pg_advisory/i.test(sql))).length(client === 'pg' ? 1 : 0);
          } finally {
            db.off('query', listener);
          }
        });
      });
    });
  }
  describe('revokedTransactions', () => {
    it('loads 120 periods with at most four evidence SELECTs while preserving marker, reversal and legacy precedence',async()=>{
      const {first:db,cleanup}=await disposableDatabase('sqlite');
      try {
        const chain={productCode:'batch_refunds',environment:'sandbox' as const,chainId:'batch-chain'},start=Date.now();
        await db('billing_products').insert({product_code:chain.productCode,name:'Batch refunds',default_provider:'apple'});
        await db('billing_accounts').insert({id:1,product_code:chain.productCode,external_account_id:'one',external_account_type:'user'});
        await db('billing_subscriptions').insert({billing_account_id:1,product_code:chain.productCode,plan_code:'personal',
          provider:'apple',provider_environment:'sandbox',provider_subscription_id:chain.chainId,status:'canceled',
          raw_provider_status:'revoked',current_period_start:new Date(start)});
        const periods=Array.from({length:120},(_,index)=>({transaction:'period-'+index,start:start+index*300000}));
        await db('billing_apple_missed_periods').insert({product_code:chain.productCode,environment:'sandbox',
          chain_id:chain.chainId,transaction_id:'period-2',status:'revoked'});
        await db('billing_apple_period_financial_events').insert([1,4].map(index=>({product_code:chain.productCode,environment:'sandbox',
          chain_id:chain.chainId,transaction_id:'period-'+index,state:index === 1 ? 'reversed' : 'revoked'})));
        await db('billing_credit_grants').insert({grant_id:'old-grant',product_code:chain.productCode,billing_account_id:1,
          meter_code:'ai_credits',grant_type:'monthly_subscription',source_provider:'apple',source_type:'subscription',
          source_id:'apple:sandbox:'+chain.chainId+':'+new Date(periods[3]!.start).toISOString(),original_amount:250,
          remaining_amount:0,status:'revoked',metadata_json:JSON.stringify({revokedReason:'Apple REFUND revoked this subscription period.'})});
        const queries:string[]=[];const listener=(query:{sql:string})=>queries.push(query.sql);
        db.on('query',listener);
        const result=await new ApplePeriodRevocationDao(db).revokedTransactions(chain,periods);
        db.off('query',listener);
        expect([...result].sort()).deep.equal(['period-0','period-2','period-3','period-4']);
        expect(queries.filter(sql=>/^select\b/i.test(sql)).length).at.most(4);
      } finally {await cleanup();}
    });
  });
  describe('preserveCurrentRefund', () => {
    it('retains exact transaction evidence without credits, and rejects an unidentifiable legacy refund', async () => {
      const {first:db,cleanup}=await disposableDatabase('sqlite');
      try {
        const chain={productCode:'preserve_refund',environment:'sandbox' as const,chainId:'legacy-chain'};
        await db('billing_products').insert({product_code:chain.productCode,name:'Preserve refund',default_provider:'apple'});
        await db('billing_accounts').insert({id:1,product_code:chain.productCode,external_account_id:'one',external_account_type:'user'});
        await db('billing_subscriptions').insert({billing_account_id:1,product_code:chain.productCode,plan_code:'personal',
          provider:'apple',provider_environment:'sandbox',provider_subscription_id:chain.chainId,status:'canceled',raw_provider_status:'revoked'});
        const preserve=()=>db.transaction(tx=>new ApplePeriodRevocationDao(tx).preserveCurrentRefund(chain));
        expect((await preserve().catch(error=>error)).code).equal('apple_recovery_review_required');
        expect(await db('billing_apple_missed_periods')).length(0);
        await db('billing_subscriptions').update({metadata_json:JSON.stringify({sourceTransactionId:'sandbox:old-refund'})});
        await preserve();await preserve();
        await db('billing_subscriptions').update({raw_provider_status:'active',metadata_json:'{}'});
        expect(await new ApplePeriodRevocationDao(db).revoked(chain,'old-refund',Date.now())).equal(true);
        expect(await db('billing_apple_missed_periods')).length(1);
        expect(await db('billing_credit_grants')).length(0);
        await db('billing_subscriptions').update({raw_provider_status:'REFUND',metadata_json:JSON.stringify({sourceTransactionId:'sandbox:old-refund'})});
        await db('billing_apple_missed_periods').update({status:'applied'});
        expect((await preserve().catch(error=>error)).code).equal('apple_recovery_review_required');
        expect((await db('billing_apple_missed_periods').first()).status).equal('applied');
      } finally {await cleanup();}
    });
  });
});
