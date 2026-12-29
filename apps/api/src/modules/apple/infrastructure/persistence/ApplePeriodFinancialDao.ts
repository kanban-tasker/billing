import { AppleFinancialHistoryDao, type AppleFinancialOutcome } from './AppleFinancialHistoryDao.js';
import type { Knex } from 'knex';
import { parseJson } from '../../../../db/knex.js';
import { conflict, HttpError } from '../../../../http/errors.js';
import { UsageDao } from '../../../usage/infrastructure/persistence/UsageDao.js';
import { ApplePeriodCreditDao } from './ApplePeriodCreditDao.js';
import { SubscriptionDao } from '../../../subscriptions/infrastructure/persistence/SubscriptionDao.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { AppleMissedPeriodDao } from './AppleMissedPeriodDao.js';
import { ApplePeriodRevocationDao } from './ApplePeriodRevocationDao.js';
import { persistRecoveryEvent } from './RecoveryProductEvents.js';
import type { Chain, ApplePeriodFinancialEvent } from '../../domain/AppleRecoveryRepository.js';

// All calls are inside the subscription-chain transaction and advisory lock.
export class ApplePeriodFinancialDao {
  constructor(private readonly db: Knex.Transaction) {}
  private identity(chain: Chain, transaction: string) {
    return {product_code:chain.productCode,environment:chain.environment,transaction_id:transaction};
  }
  async latest(chain: Chain, transaction: string) {
    return this.db('billing_apple_period_financial_events').where(this.identity(chain,transaction)).first();
  }
  async apply(chain: Chain, transaction: string, start: number, event: ApplePeriodFinancialEvent) {
    const key = this.identity(chain,transaction), prior = await this.latest(chain,transaction);
    if (prior && !this.isNewer(prior,event)) {
      await this.retryCredits(chain,transaction,start,event,prior);
      return;
    }
    await new ApplePeriodRevocationDao(this.db).preserveCurrentRefund(chain);
    await this.lockFinancialTargets(chain,transaction,event.state);
    await this.db('billing_apple_period_financial_events').insert({...key,chain_id:chain.chainId,
      state:event.state,signed_at_ms:event.signedAt,event_id:event.eventId}).onConflict(['product_code','environment','transaction_id'])
      .merge({state:event.state,signed_at_ms:event.signedAt,event_id:event.eventId,updated_at:this.db.fn.now()});
    if (prior?.state === event.state) {
      await this.reconcilePeriodCredits(chain,transaction,start,event.state);
      return;
    }
    const missed = new AppleMissedPeriodDao(this.db);
    if (event.state === 'revoked') await missed.revoke(chain,transaction,start,true);
    else await missed.reinstate(chain,transaction,start);
    const recipients = new Map<number,AppleFinancialOutcome>();
    const settlement = await this.db('billing_apple_missed_periods').where(key).first('account_id');
    if (settlement?.account_id && await this.canProcessFinancialEffect(Number(settlement.account_id),event.state))
      recipients.set(Number(settlement.account_id),'replacement_period');
    const sub = await this.db('billing_subscriptions').where({product_code:chain.productCode,provider:'apple',
      provider_environment:chain.environment,provider_subscription_id:chain.chainId}).first();
    if (sub && await this.canProcessFinancialEffect(Number(sub.billing_account_id),event.state)) {
      const account = Number(sub.billing_account_id);
      await this.credits(chain,account,start,event.state);
      // Older-period refunds change only their exact benefits, not the current subscription.
      const outcome = sub.current_period_start && new Date(sub.current_period_start).getTime() === start
        ? await this.updateCurrentAccess(chain,transaction,start,event,sub) : 'historical_period';
      recipients.set(account,outcome);
    }
    const history = new AppleFinancialHistoryDao(this.db);
    if (!recipients.size) await history.record(chain,transaction,event,null,'unlinked');
    for (const [account,outcome] of recipients) await history.record(chain,transaction,event,account,outcome);
  }
  private async updateCurrentAccess(chain: Chain, transaction: string, start: number, event: ApplePeriodFinancialEvent,
    sub: {id:number;billing_account_id:number;current_period_end:string|Date|null;plan_code:string;
      cancel_at_period_end:boolean;metadata_json:unknown}): Promise<AppleFinancialOutcome> {
    const end = sub.current_period_end ? new Date(sub.current_period_end) : null;
    const status = event.state === 'revoked' ? 'canceled' : end && end > await new WorkLeaseDao(this.db).now() ? 'active' : 'expired';
    if (status === 'active' && await this.competingSubscription(Number(sub.billing_account_id),Number(sub.id))) {
      // A reversal must settle financially even when a newer subscription owns access.
      return 'competing_subscription';
    }
    await new SubscriptionDao(this.db).applyLifecycleTransition({subscription:{provider:'apple',
      providerEnvironment:chain.environment,providerSubscriptionId:chain.chainId,productCode:chain.productCode,
      billingAccountId:Number(sub.billing_account_id),planCode:String(sub.plan_code),status,currentPeriodStart:new Date(start),
      currentPeriodEnd:end,cancelAtPeriodEnd:Boolean(sub.cancel_at_period_end),rawProviderStatus:event.state,
      metadata:parseJson(sub.metadata_json,{})},sourceTransactionId:chain.environment+':'+transaction});
    const account = await this.db('billing_accounts').where({id:sub.billing_account_id}).first('external_account_id');
    await persistRecoveryEvent(this.db,{productCode:chain.productCode,billingAccountId:Number(sub.billing_account_id),
      eventType:'plan_access.changed',idempotencyKey:'apple.financial:'+chain.environment+':'+transaction+':'+event.state+':'+String(event.signedAt),
      source:{provider:'apple',resourceType:'transaction',resourceId:chain.environment+':'+transaction},
      payload:{accountId:String(account.external_account_id),subscriptionId:chain.chainId,planCode:String(sub.plan_code),accessSource:'subscription',accessExpiresAt:end?.toISOString(),outcome:event.state,status}});
    return status;
  }
  private competingSubscription(account: number, subscription: number) {
    return this.db('billing_subscriptions').where({billing_account_id:account}).whereNot('id',subscription)
      .whereIn('status',['active','trialing']).where(q=>{ q.whereNull('current_period_end')
        .orWhere('current_period_end','>',new WorkLeaseDao(this.db).nowExpression()); }).first('id');
  }
  private isNewer(prior: Record<string,unknown>, event: ApplePeriodFinancialEvent) {
    const previous = prior.signed_at_ms === null ? null : Number(prior.signed_at_ms);
    if (previous !== null && (event.signedAt === null || event.signedAt < previous)) return false;
    if (previous === event.signedAt) {
      if (prior.state === event.state) return false;
      conflict('Apple financial events have conflicting ordering.', 'apple_financial_event_order_conflict');
    }
    return true;
  }
  private async lockFinancialTargets(chain: Chain, transaction: string, state: ApplePeriodFinancialEvent['state']) {
    const settlement = await this.db('billing_apple_missed_periods').where(this.identity(chain,transaction)).first('account_id');
    const subscription = await this.db('billing_subscriptions').where({product_code:chain.productCode,provider:'apple',
      provider_environment:chain.environment,provider_subscription_id:chain.chainId}).first('billing_account_id');
    const ids = [settlement?.account_id,subscription?.billing_account_id].filter(Boolean).map(Number);
    const query = this.db('billing_accounts').whereIn('id',ids).orderBy('id');
    if (this.db.client.config.client === 'pg') query.forUpdate();
    const accounts = await query;
    if (state === 'reversed' && accounts.some(row=>!row.deleted_at && (row.deletion_requested_at || row.deletion_operation_id)))
      throw new HttpError(503,'Account deletion is pending','Reconcile this reversal after account deletion settles.',
        'apple_account_deletion_pending',5);
  }
  private async canProcessFinancialEffect(account: number, state: ApplePeriodFinancialEvent['state']) {
    const row = await this.db('billing_accounts').where({id:account}).first();
    if (!row) return false;
    // Negative financial effects cannot be skipped if deletion later aborts.
    if (state === 'revoked') return true;
    return !row.deleted_at && !row.deletion_requested_at && !row.deletion_operation_id;
  }
  async credits(chain: Chain, account: number, start: number, state: 'revoked'|'reversed') {
    const sourceId=await new ApplePeriodCreditDao(this.db).sourceId(chain,account,start);
    if (!sourceId) return;
    const input = {productCode:chain.productCode,billingAccountId:account,sourceProvider:'apple',sourceType:'subscription',
      sourceId};
    const usage = new UsageDao(this.db);
    if (state === 'revoked') await usage.revokeUnspentBySource({...input,reason:'Apple period revoked'});
    else await usage.reinstateUnspentBySource(input);
  }

  private async retryCredits(chain: Chain, transaction: string, start: number, event: ApplePeriodFinancialEvent,
    prior: Record<string,unknown>) {
    const signedAt=prior.signed_at_ms === null ? null : Number(prior.signed_at_ms);
    if (prior.state === event.state && signedAt === event.signedAt)
      await this.reconcilePeriodCredits(chain,transaction,start,event.state);
  }

  private async reconcilePeriodCredits(chain: Chain, transaction: string, start: number, state: ApplePeriodFinancialEvent['state']) {
    await this.lockFinancialTargets(chain,transaction,state);
    const settlement=await this.db('billing_apple_missed_periods').where(this.identity(chain,transaction)).first('account_id');
    const subscription=await this.db('billing_subscriptions').where({product_code:chain.productCode,provider:'apple',
      provider_environment:chain.environment,provider_subscription_id:chain.chainId}).first('billing_account_id');
    const accounts=new Set([settlement?.account_id,subscription?.billing_account_id].filter(Boolean).map(Number));
    for (const account of accounts)
      if (await this.canProcessFinancialEffect(account,state)) await this.credits(chain,account,start,state);
  }
}
