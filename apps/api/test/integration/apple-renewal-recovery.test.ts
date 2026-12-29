import { BillingActivityDao } from '../../src/modules/billing-activity/infrastructure/persistence/BillingActivityDao.js';
import type { UsageService } from '../../src/modules/usage/application/UsageService.js';
import { WorkLeaseDao } from '../../src/modules/jobs/infrastructure/persistence/WorkLeaseDao.js';
import { config } from '../../src/config.js';
import { AppleRecoveryDao } from '../../src/modules/apple/infrastructure/persistence/AppleRecoveryDao.js';
import { expect } from 'chai';
import sinon from 'sinon';
import { randomUUID, createHash } from 'node:crypto';
import { persistRecoveryEvent } from '../../src/modules/apple/infrastructure/persistence/RecoveryProductEvents.js';
import type { TestPurchaseAuthorizationService } from '../../src/modules/review-access/application/TestPurchaseAuthorizationService.js';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { createContainer } from '../../src/di/inversify.config.js';
import { TYPES } from '../../src/di/types.js';
import type { AppleTransactionService } from '../../src/modules/apple/application/AppleTransactionService.js';
import type { GetBillingStatusUseCase } from '../../src/modules/subscriptions/application/GetBillingStatusUseCase.js';
import { UsageRepositoryImpl } from '../../src/modules/usage/infrastructure/persistence/UsageRepositoryImpl.js';
import { UsageDao } from '../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { AppleProviderAdapter } from '../../src/modules/providers/infrastructure/apple/AppleProviderAdapter.js';
import { AccountDeletionDao } from '../../src/modules/accounts/infrastructure/persistence/AccountDeletionDao.js';
import { ReviewAccessDao } from '../../src/modules/review-access/infrastructure/persistence/ReviewAccessDao.js';
import { includedCreditRolloverMetadata } from '../../src/modules/usage/domain/IncludedCreditRolloverPolicy.js';

for (const client of ['sqlite', 'pg'] as const) {
  (client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)('Apple renewal recovery on ' + client, function () {
    this.timeout(30000);
    for (const scenario of ['active admission review current legacy','active admission naturally expired current legacy','active admission expired current legacy','active admission destination legacy','active admission other environment','active admission foreign owner','active admission ambiguous legacy','expired admission revoked legacy','expired admission destination legacy','expired admission rollover legacy','expired admission expired legacy','expired admission spent legacy','expired admission other environment','active renewal','active legacy current refund','active legacy no-credit refund','active legacy lowercase no-credit refund','active legacy historical refund','active deletion-state refund','active refund reversal','active refund reversal legacy','active refund reversal non-rollover','active refund reversal legacy non-rollover','active direct revocation','expired undelivered','expired deletion-admitted refund','expired partial delivery','expired non-rollover','expired scheduled access','expired other-plan access','expired same-account quota'] as const) {
    it(scenario + ' fulfills only the recreated owner once across retries', async () => {
      const expired = !scenario.startsWith('active');
      const { first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      const eventFlag = sinon.stub(config.productEvents, 'enabled').value(true);
      try {
        const product = 'recovery_test', plan = 'personal_monthly', sku = 'personal', chain = 'sandbox_chain';
        const token = randomUUID(), now = Date.now(), duration = 300000;
        await db('billing_products').insert({ product_code: product, name: 'Recovery test', default_provider: 'apple' });
        await db('billing_accounts').insert([68,102].map(id => ({ id, product_code: product,
          external_account_id: id === 68 ? '62' : '63', external_account_type: 'user',
          deleted_at: id === 68 ? new Date(now - 5 * duration) : null })));
        await db('billing_subscriptions').insert({ billing_account_id:68, product_code:product, plan_code:plan,
          provider:'apple', provider_environment:'sandbox', provider_subscription_id:chain, status:'canceled' });
        await db('billing_apple_account_links').insert({ billing_account_id:102, product_code:product,
          provider_environment:'sandbox', bundle_id:'bundle', app_account_token:token });
        const txs = ['prior','buy','renew1','renew2'].map((transactionId,index) => {
          const start = now - 10000 - (expired ? duration : 0) + (index === 0 ? -6 : index - 3) * duration;
          return { transactionId, originalTransactionId:chain, productId:sku, purchaseDate:start, expiresDate:start + duration,
            appAccountToken:index === 0 ? 'old' : token, subscriptionGroupIdentifier:'group', price:7990,
            transactionReason:index < 2 ? 'PURCHASE' : 'RENEWAL', type:'Auto-Renewable Subscription', inAppOwnershipType:'PURCHASED' };
        });
        const current = txs[3]!;
        const decoded = (tx: typeof current) => ({ transaction:tx, signedTransactionInfo:tx.transactionId, providerEnvironment:'sandbox' as const });
        const apple = new AppleProviderAdapter();
        sinon.stub(apple, 'verifySignedTransaction').callsFake(async key => decoded(txs.find(tx => tx.transactionId === key)!));
        const currentState = sinon.stub(apple, 'currentSubscription').resolves({status:expired ? 2 : 1, verified:decoded(current)});
        const history = sinon.stub().resolves({ signedTransactions:txs.map(tx => tx.transactionId), hasMore:false });
        Object.assign(apple, {appStoreClient: () => ({getTransactionHistory:history})});
        const setToken = sinon.stub(apple, 'setSubscriptionToken');
        const c = createContainer();
        for (const [id, value] of [
          [TYPES.Knex, db], [TYPES.BillingProviderRegistry, { getProvider:() => apple }],
          [TYPES.ProviderMappingRepository, {findActiveByProviderPrice:async () => ({productCode:product,planCode:plan})}],
          [TYPES.EntitlementRepository, {list:async () => [
            {featureKey:'usage.ai_credits.monthly',value:{value:250}}, {featureKey:'usage.ai_credits.rollover',value:{value:!scenario.includes('non-rollover')}}]}],
          [TYPES.ReviewAccessOptions, {apple:{bundleId:'bundle', verificationMode:'sandbox', recoveryEnvironment:'sandbox'}, testPurchaseAuthorizationMode:'enforce'}]
        ] as const) { await c.unbind(id); c.bind(id).toConstantValue(value); }
        await db('billing_test_purchase_authorizations').insert({ billing_account_id:102, product_code:product, provider:'apple',
          provider_environment:'sandbox', provider_product_id:sku, purchase_kind:'subscription', valid_from:new Date(now-duration),
          expires_at:new Date(now+duration*10), status:'active', max_distinct_transactions:2, batch_id:'test',
          reason_code:'test_recovery', idempotency_key:'test-recreated-owner',created_by_subject:'test' });
        const service = c.get<AppleTransactionService>(TYPES.AppleTransactionService);
        const resolve = () => service.resolve(product,'63',current.transactionId);
        const recover = () => service.verify(product,{accountId:'63',accountType:'user',recoverSubscription:true,signedTransactionInfo:current.transactionId});
        const owner = async () => Number((await db('billing_subscriptions').where({provider_subscription_id:chain}).first()).billing_account_id);
        const grants = () => db('billing_credit_grants').where({product_code:product}).orderBy('period_start');
        if (scenario.includes('admission')) {
          const reviewSuppressed=scenario.includes('review current legacy');
          const earlier=scenario.includes('current legacy') ? current : txs[1]!,otherEnvironment=scenario.includes('other environment');
          const legacy={product_code:product,billing_account_id:scenario.includes('foreign owner') ? 68 : 102,
            grant_id:'existing-legacy-period',meter_code:'ai_credits',source_provider:'apple',grant_type:'monthly_subscription',
            source_type:'subscription',status:scenario.includes('revoked legacy') ? 'revoked' : scenario.includes('expired legacy') ? 'expired' : 'active',original_amount:250,
            remaining_amount:scenario.includes('spent legacy') ? 0 : 200,
            period_start:new Date(earlier.purchaseDate),period_end:new Date(scenario.includes('naturally') ? now-1 : earlier.expiresDate),
            expires_at:scenario.includes('naturally') ? new Date(now-1) : scenario.includes('expired legacy') || scenario.includes('current legacy') ? new Date(earlier.expiresDate) : null,
            source_id:'apple:'+chain+':'+new Date(earlier.purchaseDate).toISOString(),
            metadata_json:JSON.stringify(scenario.includes('ambiguous') ? {} : {providerEnvironment:otherEnvironment ? 'production' : 'sandbox',
              ...includedCreditRolloverMetadata(scenario.includes('rollover legacy'))})};
          await db('billing_credit_grants').insert(legacy);
          if (scenario.includes('current legacy')) {
            expect(await new UsageDao(db).available(product,102,'ai_credits')).equal(0);
            expect((await db('billing_credit_grants').where({grant_id:legacy.grant_id}).first()).status).equal('expired');
          }
          const command=()=>service.verify(product,{accountId:'63',accountType:'user',signedTransactionInfo:current.transactionId,
            ...(expired ? {applyMissedPurchase:true} : {recoverSubscription:true})});
          if (scenario.includes('foreign owner') || scenario.includes('ambiguous') || scenario.includes('revoked legacy')) {
            expect(await resolve()).include({disposition:expired ? 'expired_delivery_unconfirmed' : 'recovery_review_required',finishAllowed:false});
            expect((await command().catch(error=>error)).code).equal('apple_recovery_review_required');
            expect(await owner()).equal(68);
            expect(await grants()).length(1);
            expect(setToken.called).equal(false);
            return;
          }
          if(reviewSuppressed) await new AppleRecoveryDao(db).approve({productCode:product,environment:'sandbox',chainId:chain,
            source:68,destination:102},'fixture-reviewer');
          expect(await resolve()).include({disposition:expired ? 'missed_purchase_available' : 'recovery_required',finishAllowed:false});
          await command();await command();
          const ledger=await grants(),retained=ledger.find(g=>g.grant_id===legacy.grant_id)!;
          expect(ledger).length(reviewSuppressed ? 1 : otherEnvironment ? 4 : 3);
          expect(Number(retained.remaining_amount)).equal(legacy.remaining_amount);
          expect(retained.source_id).equal(legacy.source_id);
          expect(await db('billing_apple_deliveries').where({account_id:102})).length(reviewSuppressed ? 1 : 3);
          expect(await db('billing_activity_events').where({event_type:'credit_grant.monthly_subscription'})).length(reviewSuppressed ? 0 : 3);
          expect(await db('billing_account_timeline_events').where({event_type:'credit_grant.monthly_subscription'})).length(reviewSuppressed ? 0 : 3);
          expect(await owner()).equal(expired ? 68 : 102);
          expect(await resolve()).include({finishAllowed:true});
          expect(await db('billing_credit_grants').where({billing_account_id:68})).length(0);
          if (scenario.includes('current legacy')) {
            const staysExpired=scenario.includes('naturally') || reviewSuppressed,expected=reviewSuppressed ? 0 : staysExpired ? 500 : 700;
            await new UsageRepositoryImpl(new UsageDao(db)).summary(product,'63','ai_credits');
            expect(await new UsageDao(db).available(product,102,'ai_credits')).equal(expected);
            const restored=await db('billing_credit_grants').where({grant_id:legacy.grant_id}).first();
            expect(new Date(restored.expires_at).getTime()).equal(legacy.expires_at!.getTime());
            expect(restored.status).equal(staysExpired ? 'expired' : 'active');
            const creditHistory=await db('billing_activity_events').where({related_resource_type:'credit_grant',related_resource_id:String(restored.id)}).first();
            if(reviewSuppressed) expect(creditHistory).equal(undefined);
            else expect(creditHistory.status).equal(staysExpired ? 'expired' : 'active');
            await db('billing_credit_grants').where({grant_id:legacy.grant_id}).update({status:'expired'});
            await service.processNotification({notificationType:'DID_RENEW',data:{environment:'Sandbox',signedTransactionInfo:current.transactionId}});
            await service.verify(product,{accountId:'63',accountType:'user',signedTransactionInfo:current.transactionId});
            expect(await new UsageDao(db).available(product,102,'ai_credits')).equal(expected);
            expect(await grants()).length(reviewSuppressed ? 1 : 3);
          }
          if (expired) {
            await new UsageRepositoryImpl(new UsageDao(db)).summary(product,'63','ai_credits');
            expect(await new UsageDao(db).available(product,102,'ai_credits')).equal(otherEnvironment ? 750 : legacy.remaining_amount+500);
            const target=otherEnvironment ? ledger.find(g=>g.source_id==='apple:sandbox:'+chain+':'+new Date(earlier.purchaseDate).toISOString())! : retained;
            const before=Number(target.remaining_amount),settlement=await db('billing_apple_missed_periods').where({transaction_id:earlier.transactionId}).first();
            const access=await db('billing_plan_access_grants').where({id:settlement.access_grant_id}).first();
            if (!otherEnvironment) {
              const associated=await db('billing_credit_grants').where({id:target.id}).first();
              expect(associated.expires_at ? new Date(associated.expires_at).getTime() : null)
                .equal(scenario.includes('rollover legacy') ? null : new Date(access.expires_at).getTime());
              expect(JSON.parse(associated.metadata_json).includedCreditRollover===true).equal(scenario.includes('rollover legacy'));
            }
            for (const [index,notificationType] of ['REFUND','REVOKE'].entries()) {
              const signedDate=Date.now()+index*1000;
              await service.processNotification({notificationType,signedDate,data:{environment:'Sandbox',signedTransactionInfo:earlier.transactionId}});
              expect(Number((await db('billing_credit_grants').where({id:target.id}).first()).remaining_amount)).equal(0);
              expect((await db('billing_plan_access_grants').where({id:access.id}).first()).status).equal('revoked');
              await service.processNotification({notificationType:'REFUND_REVERSED',signedDate:signedDate+1,
                data:{environment:'Sandbox',signedTransactionInfo:earlier.transactionId}});
              expect(Number((await db('billing_credit_grants').where({id:target.id}).first()).remaining_amount)).equal(before);
              const restored=await db('billing_plan_access_grants').where({id:access.id}).first();
              expect(restored.status).equal('active');
              expect(new Date(restored.expires_at).getTime()).equal(new Date(access.expires_at).getTime());
              await new UsageRepositoryImpl(new UsageDao(db)).summary(product,'63','ai_credits');
              expect(await new UsageDao(db).available(product,102,'ai_credits')).equal(otherEnvironment ? 750 : legacy.remaining_amount+500);
            }
            expect(await grants()).length(otherEnvironment ? 4 : 3);
            expect(Number((await db('billing_credit_grants').where({grant_id:legacy.grant_id}).first()).remaining_amount)).equal(legacy.remaining_amount);
          }
          return;
        }
        if (expired) {
          const apply = (operationId?: string) => service.verify(product,{accountId:'63',accountType:'user',
            applyMissedPurchase:true,signedTransactionInfo:current.transactionId},operationId);
          const state = () => db('billing_apple_missed_periods').orderBy('transaction_id');
          if (scenario === 'expired same-account quota') {
            current.transactionReason = 'PURCHASE';
            history.resolves({signedTransactions:[current.transactionId],hasMore:false});
            await db('billing_subscriptions').where({provider_subscription_id:chain}).update({billing_account_id:102,
              current_period_start:new Date(current.purchaseDate),current_period_end:new Date(current.expiresDate)});
            await db.transaction(tx=>persistRecoveryEvent(tx,{productCode:product,billingAccountId:102,eventType:'subscription.activated',
              idempotencyKey:'fixture-partial-activation',source:{provider:'apple',resourceType:'transaction',resourceId:'sandbox:'+current.transactionId},
              payload:{subscriptionId:chain,activationTransactionId:current.transactionId,planCode:plan,status:'active',
                currentPeriodStart:new Date(current.purchaseDate).toISOString(),currentPeriodEnd:new Date(current.expiresDate).toISOString()}}));
            await db('billing_test_purchase_authorizations').update({max_distinct_transactions:1});
            const authority = c.get<TestPurchaseAuthorizationService>(TYPES.TestPurchaseAuthorizationService);
            const original = await authority.authorize({billingAccountId:102,productCode:product,provider:'apple',providerEnvironment:'sandbox',
              providerProductId:sku,purchaseKind:'subscription',providerTransactionKey:createHash('sha256').update('apple:sandbox:'+chain).digest('hex')});
            expect(original.authorized).equal(true);
            expect(await resolve()).include({disposition:'missed_purchase_available',finishAllowed:false});
            await apply(randomUUID());
            await apply(randomUUID());
            expect(await db('billing_test_purchase_consumptions')).length(1);
            expect(await grants()).length(1);
            expect(Number((await grants())[0]!.original_amount)).equal(250);
            expect(await owner()).equal(102);
            expect(await db('billing_plan_access_grants')).length(0);
            expect(await resolve()).include({disposition:'expired_previously_delivered',finishAllowed:true});
            return;
          }
          expect(await resolve()).include({disposition:'missed_purchase_available',subscriptionState:'expired',finishAllowed:false});
          const deletion = (await db('billing_accounts').where({id:68}).first()).deleted_at;
          await db('billing_accounts').where({id:68}).update({deleted_at:null});
          expect((await apply().catch(e=>e)).code).equal('apple_recovery_review_required');
          expect((await resolve()).finishAllowed).equal(false);
          await db('billing_accounts').where({id:68}).update({deleted_at:deletion});
          await db('billing_accounts').insert({id:103,product_code:product,external_account_id:'other',external_account_type:'user'});
          expect((await service.verify(product,{accountId:'other',accountType:'user',signedTransactionInfo:current.transactionId,
            applyMissedPurchase:true}).catch(e=>e)).code).equal('apple_recovery_review_required');
          currentState.resolves({status:4,verified:decoded(current)});
          expect((await apply().catch(e=>e)).code).equal('apple_recovery_review_required');
          currentState.resolves({status:2,verified:decoded(current)});
          expect(await state()).length(0);
          expect(await grants()).length(0);
          history.resolves({signedTransactions:['renew1','renew2'],hasMore:false});
          expect((await apply().catch(e=>e)).code).equal('apple_recovery_review_required');
          expect(await state()).length(0);
          history.resolves({signedTransactions:txs.map(tx=>tx.transactionId),hasMore:false});
          if (scenario === 'expired partial delivery') {
            await db('billing_credit_grants').insert({product_code:product,billing_account_id:102,grant_id:'existing',
              meter_code:'ai_credits',grant_type:'monthly_subscription',status:'active',original_amount:250,remaining_amount:200,
              metadata_json:JSON.stringify({includedCreditRollover:true,includedCreditRolloverPolicyVersion:1}),
              source_provider:'apple',source_type:'subscription',source_id:'apple:sandbox:'+chain+':'+new Date(txs[1]!.purchaseDate).toISOString()});
            await db('billing_plan_access_grants').insert({product_code:product,billing_account_id:102,plan_code:plan,grant_type:'support',
              starts_at:new Date(txs[1]!.purchaseDate),expires_at:new Date(txs[1]!.expiresDate),status:'expired',reason_code:'prior_access',
              idempotency_key:'prior-access',created_by_subject:'fixture'});
          }
          const original = UsageDao.prototype.grantCredits;
          let calls = 0;
          const fail = sinon.stub(UsageDao.prototype,'grantCredits').callsFake(function(this:UsageDao,input) {
            if (++calls === 2) throw Error('fixture interruption');
            return original.call(this,input);
          });
          try { expect((await apply(randomUUID()).catch(e=>e)).code).equal('apple_recovery_processing'); }
          finally { fail.restore(); }
          expect(await state()).length(0);
          expect(await db('billing_plan_access_grants').where({reason_code:'missed_subscription_period'})).length(0);
          if (scenario === 'expired scheduled access' || scenario === 'expired other-plan access') {
            await db('billing_plan_access_grants').insert({product_code:product,billing_account_id:102,plan_code:scenario === 'expired other-plan access' ? 'pro' : plan,
              grant_type:'support',status:'active',starts_at:new Date(Date.now()+120000),expires_at:new Date(Date.now()+180000),
              reason_code:'future_access',idempotency_key:'future-access',created_by_subject:'fixture'});
          }
          const results = await Promise.all([apply(randomUUID()),apply(randomUUID())]);
          expect(results.map(r => [r.status,r.fulfilled,r.subscriptionEntitled])).deep.equal([['expired',true,false],['expired',true,false]]);
          await apply(randomUUID());
          expect(await owner()).equal(68);
          expect(await state()).length(3);
          expect(await db('billing_account_timeline_events').where({event_type:'credit_grant.monthly_subscription'})).length(3);
          expect(await db('billing_activity_events').where({event_type:'credit_grant.monthly_subscription'})).length(3);
          expect(await db('billing_product_events').where({event_type:'plan_access.changed'})).length(scenario === 'expired partial delivery' ? 2 : 3);
          const access = await db('billing_plan_access_grants').where({reason_code:'missed_subscription_period'}).orderBy('starts_at');
          const expectedCount = scenario === 'expired partial delivery' ? 2 : 3;
          expect(access).length(expectedCount);
          expect(access.every(g => Number(g.billing_account_id) === 102)).equal(true);
          expect(access.reduce((ms,g)=>ms+new Date(g.expires_at).getTime()-new Date(g.starts_at).getTime(),0)).equal(expectedCount*duration);
          expect(new Date(access.at(-1)!.expires_at).getTime()-new Date(access[0]!.starts_at).getTime()).equal(expectedCount*duration);
          if (scenario === 'expired scheduled access' || scenario === 'expired other-plan access') {
            const prior=await db('billing_plan_access_grants').where({reason_code:'future_access'}).first();
            expect(new Date(access[0]!.starts_at).getTime()).at.least(new Date(prior.expires_at).getTime());
            return;
          }
          const status = c.get<GetBillingStatusUseCase>(TYPES.GetBillingStatusUseCase);
          const effective = await status.execute(product,'63');
          expect(effective).include({planCode:plan,accessSource:'complimentary'});
          expect(effective.currentPeriodEnd).equal(new Date(access[0]!.expires_at).toISOString());
          expect(effective.accessExpiresAt).equal(new Date(access.at(-1)!.expires_at).toISOString());
          const summary = await new UsageRepositoryImpl(new UsageDao(db)).summary(product,'63','ai_credits');
          expect(summary.nextIncludedCreditExpiryAt).equal(scenario === 'expired non-rollover' ? effective.currentPeriodEnd : null);
          expect((await status.execute(product,'62')).accessSource).equal('free');
          expect((await grants()).map(g=>[Number(g.billing_account_id),Number(g.original_amount)])).deep.equal([[102,250],[102,250],[102,250]]);
          expect(await new UsageDao(db).available(product,102,'ai_credits')).equal(scenario === 'expired partial delivery' ? 700 : 750);
          for (const t of txs.slice(1)) expect(await service.resolve(product,'63',t.transactionId)).include({
            disposition:'expired_previously_delivered',transactionId:t.transactionId,finishAllowed:true});
          expect((await service.resolve(product,'63','prior')).finishAllowed).equal(false);
          if (scenario === 'expired deletion-admitted refund') {
            const admission = await new AccountDeletionDao(db).accept({productCode:product,accountId:'63',accountType:'user',
              operationId:randomUUID(),fingerprint:'a'.repeat(64)});
            expect(admission.status).equal('accepted');
            expect((await db('billing_accounts').where({id:102}).first()).deleted_at).not.equal(null);
            const target=access.at(-1)!;
            const ordinary=await new ReviewAccessDao(db).revokePlanAccessGrant({id:Number(target.id),
              expectedVersion:Number(target.version),actorSubject:'admin',reasonCode:'ordinary_edit'}).catch(error=>error);
            expect(ordinary.message).equal('Billing account is unavailable.');
            const notification = {notificationType:'REFUND',data:{environment:'Sandbox',signedTransactionInfo:current.transactionId}};
            await service.processNotification(notification);
            await service.processNotification(notification);
            const settlement = await db('billing_apple_missed_periods').where({transaction_id:current.transactionId}).first();
            expect(settlement.status).equal('revoked');
            expect((await db('billing_plan_access_grants').where({id:settlement.access_grant_id}).first()).status).equal('revoked');
            expect((await grants()).find(g=>g.source_id.endsWith(new Date(current.purchaseDate).toISOString()))!.remaining_amount)
              .satisfies((v:unknown)=>Number(v)===0);
            expect((await db('billing_apple_period_financial_events').where({transaction_id:current.transactionId}).first()).state).equal('revoked');
            expect(await db('billing_activity_events').where({billing_account_id:102,event_type:'apple.revoked',
              related_resource_id:current.transactionId})).length(1);
            return;
          }
          await service.processNotification({notificationType:'REFUND',data:{environment:'Sandbox',signedTransactionInfo:current.transactionId}});
          expect(await resolve()).include({disposition:'revoked',finishAllowed:false});
          expect((await apply().catch(e=>e)).code).equal('apple_recovery_unavailable');
          expect((await state()).filter(r=>r.status==='revoked')).length(1);
          await service.processNotification({notificationType:'REFUND',data:{environment:'Sandbox',signedTransactionInfo:current.transactionId}});
          const revokedEvents = await db('billing_product_events').where({event_type:'plan_access.changed'});
          const revokedPayloads = revokedEvents.map(e=>JSON.parse(e.payload_json)).filter(e=>e.outcome === 'revoked');
          expect(revokedPayloads).deep.equal([{accountId:'63',planCode:plan,accessSource:'complimentary',
            accessGrantType:'support',accessExpiresAt:new Date(access.at(-1)!.expires_at).toISOString(),outcome:'revoked'}]);
          expect(await db('billing_plan_access_grants').where({reason_code:'missed_subscription_period',status:'revoked'})).length(1);
          expect((await grants()).find(g=>g.source_id.endsWith(new Date(current.purchaseDate).toISOString()))!.remaining_amount).satisfies((v:unknown)=>Number(v)===0);
          expect(await db('billing_activity_events').where({billing_account_id:102,event_type:'apple.revoked',
            related_resource_id:current.transactionId})).length(1);
          expect(await db('billing_account_timeline_events').where({billing_account_id:102,event_type:'apple.revoked',
            related_resource_id:current.transactionId})).length(1);
          if (scenario === 'expired undelivered') {
            const otherChain = chain+'_another_missed_purchase';
            await db('billing_subscriptions').insert({billing_account_id:68,product_code:product,plan_code:plan,provider:'apple',
              provider_environment:'sandbox',provider_subscription_id:otherChain,status:'canceled'});
            const {grant,...period} = {transaction:'additional_missed_period',product:sku,start:current.purchaseDate-duration,
              end:current.purchaseDate,grant:await c.get<UsageService>(TYPES.UsageService)
                .prepareSubscriptionCredits({productCode:product,planCode:plan,billingAccountId:102,provider:'apple',
                  providerEnvironment:'sandbox',providerSubscriptionId:otherChain,periodStart:new Date(current.purchaseDate-duration),
                  periodEnd:new Date(current.purchaseDate)})};
            await new AppleRecoveryDao(db).settleMissedPeriods({productCode:product,environment:'sandbox',chainId:otherChain,
              source:68,destination:102},[{...period,grant}],plan,token,new Date(now+duration*10),null);
            const next = await db('billing_plan_access_grants').where({reason_code:'missed_subscription_period'}).orderBy('starts_at','desc').first();
            expect(new Date(next.starts_at).getTime()).at.least(new Date(access.at(-1)!.expires_at).getTime());
          }
          const reversalTime = Date.now();
          for (let retry=0;retry<2;retry++) await service.processNotification({notificationType:'REFUND_REVERSED',
            signedDate:reversalTime,data:{environment:'Sandbox',signedTransactionInfo:current.transactionId}});
          expect((await state()).filter(r=>r.status==='revoked')).length(0);
          const restored = await db('billing_plan_access_grants').where({id:access.at(-1)!.id}).first();
          expect(restored.status).equal('active');
          expect(new Date(restored.expires_at).getTime()).equal(new Date(access.at(-1)!.expires_at).getTime());
          const restoredCredit = (await grants()).find(g=>g.source_id.endsWith(new Date(current.purchaseDate).toISOString()))!;
          expect(Number(restoredCredit.remaining_amount)).equal(250);
          expect(restoredCredit.expires_at ? new Date(restoredCredit.expires_at).getTime() : null)
            .equal(scenario === 'expired non-rollover' ? new Date(access.at(-1)!.expires_at).getTime() : null);
          expect(await grants()).length(scenario === 'expired undelivered' ? 4 : 3);
          expect(await owner()).equal(68);
          expect(await db('billing_credit_grants').where({billing_account_id:68})).length(0);
          expect(await db('billing_activity_events').where({billing_account_id:102,event_type:'apple.reversed',
            related_resource_id:current.transactionId})).length(1);
          expect(await db('billing_account_timeline_events').where({billing_account_id:102,event_type:'apple.reversed',
            related_resource_id:current.transactionId})).length(1);
          expect(setToken.called).equal(false);
          return;
        }
        history.resolves({signedTransactions:['renew1','renew2'], hasMore:false});
        expect((await resolve()).disposition).equal('recovery_review_required');
        const denied = await recover().catch(error => error);
        expect(denied.code).equal('apple_recovery_review_required');
        expect(await owner()).equal(68);
        expect(await grants()).length(0);
        history.resolves({signedTransactions:txs.map(tx=>tx.transactionId), hasMore:false});
        const otherReceipt = {product_code:product, environment:'sandbox', transaction_id:'buy', account_id:68, store_product_id:sku};
        await db('billing_apple_deliveries').insert(otherReceipt);
        expect((await resolve()).disposition).equal('recovery_review_required');
        expect((await recover().catch(error => error)).code).equal('apple_recovery_review_required');
        expect(await owner()).equal(68);
        expect(await grants()).length(0);
        await db('billing_apple_deliveries').where(otherReceipt).delete();
        const foreignGrant = {product_code:product, billing_account_id:68, grant_id:'prior-delivery', meter_code:'ai_credits',
          source_provider:'apple', grant_type:'monthly_subscription', source_type:'subscription', status:'active',
          original_amount:250, remaining_amount:0, source_id:'apple:sandbox:'+chain+':'+ new Date(txs[1]!.purchaseDate).toISOString()};
        await db('billing_credit_grants').insert(foreignGrant);
        expect((await resolve()).disposition).equal('recovery_review_required');
        expect((await recover().catch(error => error)).code).equal('apple_recovery_review_required');
        expect(await owner()).equal(68);
        expect(await grants()).length(1);
        await db('billing_credit_grants').where({grant_id:foreignGrant.grant_id}).delete();
        expect(await resolve()).include({disposition:'recovery_required',finishAllowed:false});
        expect(await service.resolve(product,'63','buy')).include({disposition:'recovery_required',finishAllowed:false});
        expect(await service.resolve(product,'63','prior')).include({disposition:'expired_delivery_unconfirmed',finishAllowed:false});
        expect(await owner()).equal(68);
        const originalLink = AppleRecoveryDao.prototype.link;
        const refundBeforeLink = sinon.stub(AppleRecoveryDao.prototype,'link').callsFake(async function(this:AppleRecoveryDao,...args) {
          await new AppleRecoveryDao(db).revokeMissedPeriod(args[0],'buy',txs[1]!.purchaseDate,true);
          return originalLink.apply(this,args);
        });
        try { expect((await recover().catch(e=>e)).code).equal('apple_recovery_processing'); }
        finally { refundBeforeLink.restore(); }
        expect((await resolve()).disposition).equal('recovery_review_required');
        expect(await owner()).equal(68);
        expect(await grants()).length(0);
        await db('billing_apple_missed_periods').where({transaction_id:'buy'}).delete();
        for (const expireDuringFulfillment of [false,true]) {
          const expiredAtCommit = sinon.stub(WorkLeaseDao.prototype,'now').resolves(new Date(current.expiresDate+1));
          if (expireDuringFulfillment) expiredAtCommit.onFirstCall().resolves(new Date());
          try { expect((await recover().catch(e=>e)).code).equal('apple_recovery_processing'); }
          finally { expiredAtCommit.restore(); }
          expect(await owner()).equal(68);
          expect(await grants()).length(0);
          expect(await db('billing_apple_deliveries').where({transaction_id:current.transactionId})).length(0);
        }
        await db('billing_apple_recoveries').where({product_code:product}).delete();
        const approved = new AppleRecoveryDao(db);
        const approvedClaim = {productCode:product,environment:'sandbox' as const,chainId:chain,source:68,destination:102};
        await approved.approve(approvedClaim,'fixture-reviewer');
        await approved.revokeMissedPeriod(approvedClaim,current.transactionId,current.purchaseDate,true);
        expect((await recover().catch(e=>e)).code).equal('apple_recovery_processing');
        expect(await owner()).equal(68);
        expect(await grants()).length(0);
        expect(await db('billing_apple_deliveries').where({transaction_id:current.transactionId})).length(0);
        await db('billing_apple_recoveries').where({product_code:product}).delete();
        await db('billing_apple_missed_periods').where({transaction_id:current.transactionId}).delete();
        const afterLink = sinon.stub(AppleRecoveryDao.prototype,'link').callsFake(async function(this:AppleRecoveryDao,...args) {
          await originalLink.apply(this,args);
          throw Error('process exits after atomic link');
        });
        try { expect((await Promise.allSettled([recover()]))[0]!.status).equal('rejected'); }
        finally { afterLink.restore(); }
        const restarted = new AppleRecoveryDao(db);
        expect(await restarted.delivered({productCode:product,environment:'sandbox',chainId:chain},102,current.transactionId,sku)).equal(true);
        expect((await resolve()).finishAllowed).equal(true);
        expect((await recover()).subscriptionEntitled).equal(true);
        expect(await owner()).equal(102);
        const status = c.get<GetBillingStatusUseCase>(TYPES.GetBillingStatusUseCase);
        expect((await status.execute(product,'63')).planCode).equal(plan);
        expect((await status.execute(product,'62')).accessSource).equal('free');
        expect((await service.resolve(product,'63','buy')).disposition).equal('expired_previously_delivered');
        await Promise.all([recover(), service.processNotification({notificationType:'DID_RENEW',
          data:{environment:'Sandbox',signedTransactionInfo:current.transactionId}})]);
        expect((await resolve()).finishAllowed).equal(true);
        const ledger = await grants();
        expect(ledger.map(g => [Number(g.billing_account_id),Number(g.original_amount)]))
          .deep.equal([[102,250],[102,250],[102,250]]);
        expect(new Set(ledger.map(g=>g.source_id)).size).equal(3);
        if (scenario.startsWith('active legacy')) {
          const refunded=scenario === 'active legacy historical refund' ? txs[1]! : current;
          const legacy=new UsageDao(db);
          await legacy.revokeUnspentBySource({productCode:product,billingAccountId:102,sourceProvider:'apple',sourceType:'subscription',
            sourceId:'apple:sandbox:'+chain+':'+new Date(refunded.purchaseDate).toISOString(),reason:'Apple REFUND revoked this subscription period.'});
          const lowercase=scenario.includes('lowercase');
          const metadata=lowercase ? {transaction:{...refunded,revocationDate:Date.now()},sourceTransactionId:'sandbox:'+refunded.transactionId} :
            {providerEnvironment:'sandbox',lifecycleType:'REFUND',sourceTransactionId:'sandbox:'+refunded.transactionId};
          if (refunded === current) await db('billing_subscriptions').where({provider_subscription_id:chain}).update({
            status:'canceled',raw_provider_status:lowercase ? 'revoked' : 'REFUND',metadata_json:JSON.stringify(metadata)});
          if (scenario.includes('no-credit'))
            await db('billing_credit_grants').where({source_id:'apple:sandbox:'+chain+':'+new Date(refunded.purchaseDate).toISOString()}).delete();
          const priorGrantCount=(await grants()).length;
          await db('billing_apple_deliveries').delete();
          // Legacy installations have neither exact receipts nor recovery cutovers.
          await db('billing_apple_recoveries').delete();
          expect(await db('billing_apple_missed_periods')).length(0);
          expect(await db('billing_apple_period_financial_events')).length(0);
          const repository=new AppleRecoveryDao(db);
          expect(await repository.historicallyDelivered({productCode:product,environment:'sandbox',chainId:chain},102,
            refunded.transactionId,refunded.purchaseDate,plan)).equal(false);
          expect(await service.resolve(product,'63',refunded.transactionId)).include({disposition:'revoked',finishAllowed:false});
          for (let retry=0;retry<2;retry++) {
            expect((await service.verify(product,{accountId:'63',accountType:'user',signedTransactionInfo:refunded.transactionId})).subscriptionEntitled).equal(false);
            await service.processNotification({notificationType:'DID_RENEW',data:{environment:'Sandbox',signedTransactionInfo:refunded.transactionId}});
          }
          expect((await db('billing_subscriptions').where({provider_subscription_id:chain}).first()).status)
            .equal(refunded === current ? 'canceled' : 'active');
          expect(await db('billing_apple_deliveries').where({transaction_id:refunded.transactionId})).length(0);
          expect(await grants()).length(priorGrantCount);
          const next={...current,transactionId:'new-paid-period',transactionReason:'PURCHASE',purchaseDate:Date.now(),expiresDate:Date.now()+duration};
          (apple.verifySignedTransaction as sinon.SinonStub).withArgs(next.transactionId).resolves({transaction:next,
            signedTransactionInfo:next.transactionId,providerEnvironment:'sandbox'});
          for (let retry=0;retry<2;retry++)
            expect((await service.verify(product,{accountId:'63',accountType:'user',signedTransactionInfo:next.transactionId})).subscriptionEntitled).equal(true);
          expect(await grants()).length(priorGrantCount+1);
          expect((await grants()).filter(g=>new Date(g.period_start).getTime() === next.purchaseDate)).length(1);
          expect(await service.resolve(product,'63',refunded.transactionId)).include({disposition:'revoked',finishAllowed:false});
          expect((await service.verify(product,{accountId:'63',accountType:'user',signedTransactionInfo:refunded.transactionId})).subscriptionEntitled).equal(false);
          return;
        }
        await service.processNotification({notificationType:'REFUND',data:{environment:'Sandbox',signedTransactionInfo:'buy'}});
        expect(Number((await grants()).find(g=>g.source_id.endsWith(new Date(txs[1]!.purchaseDate).toISOString()))!.remaining_amount)).equal(0);
        expect((await status.execute(product,'63')).planCode).equal(plan);
        expect(await db('billing_activity_events').where({billing_account_id:102,event_type:'apple.revoked',related_resource_id:'buy'})).length(1);
        expect(await db('billing_account_timeline_events').where({billing_account_id:102,event_type:'apple.revoked',related_resource_id:'buy'})).length(1);
        if (scenario === 'active direct revocation') {
          Object.assign(current,{revocationDate:Date.now()});
          expect((await service.verify(product,{accountId:'63',accountType:'user',signedTransactionInfo:current.transactionId})).subscriptionEntitled).equal(false);
          Reflect.deleteProperty(current,'revocationDate');
          expect(await db('billing_activity_events').where({billing_account_id:102,event_type:'apple.revoked',
            related_resource_id:current.transactionId})).length(1);
          expect((await service.verify(product,{accountId:'63',accountType:'user',signedTransactionInfo:current.transactionId})).subscriptionEntitled).equal(false);
          expect(await resolve()).include({disposition:'revoked',finishAllowed:false});
          expect((await status.execute(product,'63')).accessSource).equal('free');
          const replacement = {...current,transactionId:'replacement',transactionReason:'PURCHASE',purchaseDate:Date.now(),expiresDate:Date.now()+duration};
          const replacementProof = {transaction:replacement,signedTransactionInfo:'replacement',providerEnvironment:'sandbox' as const};
          (apple.verifySignedTransaction as sinon.SinonStub).withArgs('replacement').resolves(replacementProof);
          for (let replay=0;replay<2;replay++)
            expect((await service.verify(product,{accountId:'63',accountType:'user',signedTransactionInfo:'replacement'})).subscriptionEntitled).equal(true);
          await service.processNotification({notificationType:'DID_RENEW',data:{environment:'Sandbox',signedTransactionInfo:'replacement'}});
          expect(await grants()).length(4);
          expect((await grants()).filter(g=>new Date(g.period_start).getTime() === replacement.purchaseDate)).length(1);
          expect((await status.execute(product,'63')).planCode).equal(plan);
          return;
        }
        if (scenario === 'active deletion-state refund') {
          const period = (await grants()).find(g=>new Date(g.period_start).getTime() === current.purchaseDate)!;
          await db('billing_credit_grants').where({id:period.id}).update({remaining_amount:200});
          const signedAt = Date.now();
          const financial = (type:'REFUND'|'REFUND_REVERSED', time:number) => service.processNotification({
            notificationType:type,signedDate:time,notificationUUID:type+':'+time,
            data:{environment:'Sandbox',signedTransactionInfo:current.transactionId}});
          await db('billing_accounts').where({id:102}).update({deletion_requested_at:new Date(),deletion_operation_id:randomUUID()});
          await financial('REFUND',signedAt);
          await financial('REFUND',signedAt+1000);
          expect(Number((await db('billing_credit_grants').where({id:period.id}).first()).remaining_amount)).equal(0);
          expect((await db('billing_subscriptions').where({provider_subscription_id:chain}).first()).status).equal('canceled');
          const deferred = await financial('REFUND_REVERSED',signedAt+2000).catch(e=>e);
          expect(deferred).include({status:503,code:'apple_account_deletion_pending'});
          expect((await db('billing_apple_period_financial_events').where({transaction_id:current.transactionId}).first()).state).equal('revoked');
          expect(await db('billing_activity_events').where({event_type:'apple.reversed',related_resource_id:current.transactionId})).length(0);
          // Simulate deletion being aborted: refunded service must not silently return.
          await db('billing_accounts').where({id:102}).update({deletion_requested_at:null,deletion_operation_id:null});
          expect((await status.execute(product,'63')).accessSource).equal('free');
          expect((await db('billing_credit_grants').where({id:period.id}).first()).status).equal('revoked');
          await financial('REFUND',signedAt+1000);
          expect(Number((await db('billing_credit_grants').where({id:period.id}).first()).remaining_amount)).equal(0);
          await financial('REFUND_REVERSED',signedAt+2000);
          await financial('REFUND_REVERSED',signedAt+2000);
          expect((await status.execute(product,'63')).planCode).equal(plan);
          expect(Number((await db('billing_credit_grants').where({id:period.id}).first()).remaining_amount)).equal(200);
          expect(await db('billing_activity_events').where({event_type:'apple.reversed',related_resource_id:current.transactionId})).length(1);
          expect(await grants()).length(3);
          return;
        }
        if (scenario.startsWith('active refund reversal')) {
          const period = (await grants()).find(g=>new Date(g.period_start).getTime() === current.purchaseDate)!;
          if (scenario.includes('legacy')) await db('billing_credit_grants').where({id:period.id}).update({
            source_id:'apple:'+chain+':'+new Date(current.purchaseDate).toISOString(),
            metadata_json:JSON.stringify({...JSON.parse(period.metadata_json),providerEnvironment:'sandbox'})});
          await db('billing_credit_grants').where({id:period.id}).update({remaining_amount:200});
          const signedAt = Date.now();
          const financial = (type: 'REFUND'|'REFUND_REVERSED', time: number) => service.processNotification({
            notificationType:type,notificationUUID:type+':'+time,signedDate:time,
            data:{environment:'Sandbox',signedTransactionInfo:current.transactionId}});
          const options = c.get<{apple:{recoveryEnvironment:string}}>(TYPES.ReviewAccessOptions);
          options.apple.recoveryEnvironment = 'disabled';
          await financial('REFUND',signedAt);
          expect((await status.execute(product,'63')).accessSource).equal('free');
          expect(Number((await db('billing_credit_grants').where({id:period.id}).first()).remaining_amount)).equal(0);
          expect(await db('billing_account_timeline_events').where({event_type:'credit_grant.monthly_subscription'})).length(3);
          expect(await db('billing_activity_events').where({event_type:'credit_grant.monthly_subscription'})).length(3);
          const missedChain = chain+'_after_ordinary_refund';
          await db('billing_subscriptions').insert({billing_account_id:68,product_code:product,plan_code:plan,provider:'apple',
            provider_environment:'sandbox',provider_subscription_id:missedChain,status:'canceled'});
          const missedStart = current.purchaseDate-duration*2, missedEnd = missedStart+duration;
          const missedGrant = await c.get<UsageService>(TYPES.UsageService).prepareSubscriptionCredits({productCode:product,
            planCode:plan,billingAccountId:102,provider:'apple',providerEnvironment:'sandbox',providerSubscriptionId:missedChain,
            periodStart:new Date(missedStart),periodEnd:new Date(missedEnd)});
          await new AppleRecoveryDao(db).settleMissedPeriods({productCode:product,environment:'sandbox',chainId:missedChain,
            source:68,destination:102},[{transaction:'after_ordinary_refund',product:sku,start:missedStart,end:missedEnd,grant:missedGrant}],
            plan,token,new Date(now+duration*10),null);
          const allocated = await db('billing_plan_access_grants').where({reason_code:'missed_subscription_period'}).first();
          expect(new Date(allocated.starts_at).getTime()).at.least(current.expiresDate);
          const interruption = sinon.stub(UsageDao.prototype,'reinstateUnspentBySource').rejects(Error('fixture reversal interruption'));
          try { expect(String(await financial('REFUND_REVERSED',signedAt+1000).catch(e=>e))).contains('fixture reversal interruption'); }
          finally { interruption.restore(); }
          expect((await status.execute(product,'63')).accessSource).equal('free');
          const auditFailure = sinon.stub(BillingActivityDao.prototype,'record').rejects(Error('fixture audit interruption'));
          try { expect(String(await financial('REFUND_REVERSED',signedAt+1000).catch(e=>e))).contains('fixture audit interruption'); }
          finally { auditFailure.restore(); }
          expect((await status.execute(product,'63')).accessSource).equal('free');
          expect(await db('billing_account_timeline_events').where({event_type:'apple.reversed',related_resource_id:current.transactionId})).length(0);
          expect(Number((await db('billing_credit_grants').where({id:period.id}).first()).remaining_amount)).equal(0);
          await financial('REFUND_REVERSED',signedAt+1000);
          await financial('REFUND_REVERSED',signedAt+1000);
          expect(await db('billing_activity_events').where({billing_account_id:102,event_type:'apple.reversed',related_resource_id:current.transactionId})).length(1);
          expect(await db('billing_account_timeline_events').where({billing_account_id:102,event_type:'apple.reversed',related_resource_id:current.transactionId})).length(1);
          await financial('REFUND',signedAt);
          await service.processNotification({notificationType:'DID_RENEW',data:{environment:'Sandbox',signedTransactionInfo:current.transactionId}});
          const restored = await db('billing_credit_grants').where({id:period.id}).first();
          expect(Number(restored.remaining_amount)).equal(200);
          expect(restored.expires_at ? new Date(restored.expires_at).getTime() : null)
            .equal(scenario.includes('non-rollover') ? current.expiresDate : null);
          expect(await grants()).length(4);
          expect(await db('billing_account_timeline_events').where({event_type:'credit_grant.monthly_subscription'})).length(4);
          expect((await status.execute(product,'63')).planCode).equal(plan);
          const subscription = await db('billing_subscriptions').where({provider_subscription_id:chain}).first();
          expect(new Date(subscription.current_period_end).getTime()).equal(current.expiresDate);
          await financial('REFUND',signedAt+2000);
          await financial('REFUND_REVERSED',signedAt+1000);
          expect((await status.execute(product,'63')).accessSource).equal('free');
          expect(Number((await db('billing_credit_grants').where({id:period.id}).first()).remaining_amount)).equal(0);
          await db('billing_subscriptions').insert({billing_account_id:102,product_code:product,plan_code:plan,provider:'stripe',
            provider_subscription_id:'competing_paid_subscription',status:'active',current_period_start:new Date(now),
            current_period_end:new Date(now+duration*2)});
          await financial('REFUND_REVERSED',signedAt+3000);
          await financial('REFUND_REVERSED',signedAt+3000);
          expect((await db('billing_subscriptions').where({provider_subscription_id:chain}).first()).status).equal('canceled');
          expect((await db('billing_subscriptions').where({provider_subscription_id:'competing_paid_subscription'}).first()).status).equal('active');
          expect(Number((await db('billing_credit_grants').where({id:period.id}).first()).remaining_amount)).equal(200);
          expect(await db('billing_activity_events').where({event_type:'apple.refund_reversal.review_required',status:'manual_review'})).length(1);
          expect((await db('billing_apple_period_financial_events').where({transaction_id:current.transactionId}).first()).state).equal('reversed');
          const usage = new UsageDao(db);
          await usage.summary(product,'63','ai_credits');
          await usage.summary(product,'63','ai_credits');
          const afterSummary = await db('billing_credit_grants').where({id:period.id}).first();
          expect(afterSummary.status).equal('active');
          expect(Number(afterSummary.remaining_amount)).equal(200);
          expect(afterSummary.expires_at ? new Date(afterSummary.expires_at).getTime() : null)
            .equal(scenario.includes('non-rollover') ? current.expiresDate : null);
          if (scenario.includes('non-rollover')) {
            const clock = sinon.useFakeTimers({now:current.expiresDate+1,toFake:['Date']});
            try {
              await usage.summary(product,'63','ai_credits');
              expect((await db('billing_credit_grants').where({id:period.id}).first()).status).equal('expired');
            } finally {clock.restore();}
          }
          return;
        }
        const options = c.get<{apple:{recoveryEnvironment:string}}>(TYPES.ReviewAccessOptions);
        options.apple.recoveryEnvironment = 'disabled';
        await service.processNotification({notificationType:'REFUND',data:{environment:'Sandbox',signedTransactionInfo:current.transactionId}});
        expect(await resolve()).include({disposition:'revoked',finishAllowed:false});
        await service.processNotification({notificationType:'DID_RENEW',data:{environment:'Sandbox',signedTransactionInfo:current.transactionId}});
        expect((await service.verify(product,{accountId:'63',accountType:'user',signedTransactionInfo:current.transactionId})).subscriptionEntitled).equal(false);
        options.apple.recoveryEnvironment = 'sandbox';
        expect((await status.execute(product,'63')).accessSource).equal('free');
        expect((await recover()).subscriptionEntitled).equal(false);
        expect((await status.execute(product,'63')).accessSource).equal('free');
        expect(await resolve()).include({disposition:'revoked',finishAllowed:false});
        expect(await grants()).length(3);
        expect(setToken.called).equal(false);
      } finally { eventFlag.restore(); await cleanup(); }
    });
    }
  });
}
