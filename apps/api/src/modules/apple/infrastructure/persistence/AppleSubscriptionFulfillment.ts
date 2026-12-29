import { applePhase } from '../../../../telemetry/AppleVerificationTiming.js';
import { ApplePeriodFinancialDao } from './ApplePeriodFinancialDao.js';
import { ApplePeriodRevocationDao } from './ApplePeriodRevocationDao.js';
import { ApplePeriodCreditDao } from './ApplePeriodCreditDao.js';
import { grantCreditsWithHistory } from '../../../usage/infrastructure/persistence/TransactionalCreditGrant.js';
import { UsageDao } from '../../../usage/infrastructure/persistence/UsageDao.js';
import type { Knex } from 'knex';
import { conflict } from '../../../../http/errors.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { SubscriptionDao } from '../../../subscriptions/infrastructure/persistence/SubscriptionDao.js';
import { ReviewAccessDao } from '../../../review-access/infrastructure/persistence/ReviewAccessDao.js';
import type { Chain, RecoveryActivation } from '../../domain/AppleRecoveryRepository.js';
import { persistRecoveryEvent } from './RecoveryProductEvents.js';

// Caller holds the chain lock for this transaction, including refund markers.
export async function fulfillAppleSubscription(db: Knex.Transaction, chain: Chain, account: number,
  input: RecoveryActivation, requireActive = false) {
  const start = input.lifecycle.subscription.currentPeriodStart;
  await new ApplePeriodRevocationDao(db).preserveCurrentRefund(chain);
  if (input.revoked) {
    const financial = new ApplePeriodFinancialDao(db);
    await financial.apply(chain,input.transaction,start?.getTime() ?? 0,{state:'revoked',signedAt:input.signedAt ?? null,eventId:null});
    const latest = await financial.latest(chain,input.transaction);
    // An older revoked JWS must not undo a later verified reversal. A future
    // revocation needs its marker now, but cannot cancel the paid period in use.
    if (latest?.state === 'reversed' || (chain.environment === 'production' && start && start.getTime() > Date.now()))
      return {status:'canceled',subscriptionEntitled:false,stale:true,activated:false,activationEventId:null};
  }
  const revoked = await new ApplePeriodRevocationDao(db).revoked(chain,input.transaction,start?.getTime());
  if (revoked && !input.revoked) {
    if (requireActive) conflict('The Apple period is revoked.', 'apple_recovery_review_required');
    return {status:'canceled',subscriptionEntitled:false,stale:true,activated:false,activationEventId:null};
  }
  const event = input.lifecycle.activationEvent;
  const result = await new SubscriptionDao(db).applyLifecycleTransition(input.lifecycle,
    event ? tx=>persistRecoveryEvent(tx,event) : undefined);
  if (requireActive && (!result.subscriptionEntitled || result.stale))
    conflict('Recovery state changed before activation.', 'apple_recovery_conflict');
  const subscription = await db('billing_subscriptions').where({product_code:chain.productCode,provider:'apple',
    provider_environment:chain.environment,provider_subscription_id:chain.chainId,billing_account_id:account}).first('id');
  if (!subscription) conflict('Apple subscription ownership changed.', 'apple_recovery_conflict');
  // Recovery links several periods in a single transaction. Keep that work in
  // the recovery phase. Only direct activation has the per-period timings.
  if (result.subscriptionEntitled && !result.stale && !input.suppressCurrentAllowance) {
    if (!requireActive) applePhase('appleAllowanceMs');
    await fulfillCurrentAllowance(db,chain,account,input,Number(subscription.id));
  }
  if (!requireActive) applePhase('appleFinalizationMs');
  if (input.authorization) {
    const finalized = await new ReviewAccessDao(db).finalizeTestPurchaseConsumption({...input.authorization,
      fulfillment:{kind:'subscription',internalId:Number(subscription.id),providerResourceId:chain.chainId}});
    if (finalized === 'conflict') conflict('Apple tester authority changed.', 'test_purchase_consumption_conflict');
  }
  if (result.subscriptionEntitled && !result.stale) {
    const end = input.lifecycle.subscription.currentPeriodEnd;
    if (!end || end <= await new WorkLeaseDao(db).now())
      conflict('The Apple period expired during fulfillment.', 'apple_recovery_unavailable');
    await db('billing_apple_deliveries').insert({product_code:chain.productCode,environment:chain.environment,
      transaction_id:input.transaction,account_id:account,store_product_id:input.product}).onConflict().ignore();
  }
  return result;
}

async function fulfillCurrentAllowance(db: Knex.Transaction, chain: Chain, account: number,
  input: RecoveryActivation, billingSubscriptionId: number): Promise<void> {
  const start=input.lifecycle.subscription.currentPeriodStart;
  const existing=start ? await new ApplePeriodCreditDao(db).find(chain,account,start.getTime()) : undefined;
  if (existing?.status==='expired') await new UsageDao(db).reactivateIncludedCreditAllowance({
    productCode:chain.productCode,billingAccountId:account,grantId:Number(existing.id),billingSubscriptionId});
  if (input.currentGrant) await grantCreditsWithHistory(db,existing ? {...input.currentGrant,sourceId:String(existing.source_id)} : input.currentGrant);
}
