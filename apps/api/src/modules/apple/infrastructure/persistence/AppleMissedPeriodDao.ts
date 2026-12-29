import { grantCreditsWithHistory } from '../../../usage/infrastructure/persistence/TransactionalCreditGrant.js';
import { ApplePeriodCreditDao } from './ApplePeriodCreditDao.js';
import { persistRecoveryEvent } from './RecoveryProductEvents.js';
import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { parseJson } from '../../../../db/knex.js';
import { conflict } from '../../../../http/errors.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { ReviewAccessDao } from '../../../review-access/infrastructure/persistence/ReviewAccessDao.js';
import { UsageDao } from '../../../usage/infrastructure/persistence/UsageDao.js';
import type { RecoveryPeriod } from '../../domain/AppleRecoveryHistory.js';
import { anchoredRenewalGap } from './AppleRenewalGap.js';
import type { Chain, Claim, RecoveryAllowance, RenewalGap } from '../../domain/AppleRecoveryRepository.js';

const settlements = 'billing_apple_missed_periods';
export const missedPurchaseReason = 'missed_subscription_period';
const identity = (chain: Chain, transaction: string) => ({
  product_code: chain.productCode, environment: chain.environment, transaction_id: transaction
});
const instant = (value: Date | string | number) => new Date(value).getTime();
interface PeriodEvidence {
  prior?: Record<string,unknown>;
  activations: Record<string,unknown>[];
  delivered: boolean;
}

export class AppleMissedPeriodDao {
  constructor(private readonly db: Knex.Transaction) {}

  async eligible(claim: Claim, periods: RecoveryPeriod[], plan: string, lock: boolean, gap?: RenewalGap) {
    if (!periods.length) return false;
    const query = this.db('billing_accounts').where({product_code:claim.productCode})
      .whereIn('id',[claim.source,claim.destination]).orderBy('id');
    if (lock && this.db.client.config.client === 'pg') query.forUpdate();
    const accounts = await query;
    const source = accounts.find(a => Number(a.id) === claim.source);
    const destination = accounts.find(a => Number(a.id) === claim.destination);
    if (!source || !destination || destination.deleted_at || destination.deletion_requested_at || destination.deletion_operation_id) return false;
    if (claim.source !== claim.destination && (!source.deleted_at || source.deletion_requested_at ||
        source.deletion_operation_id || instant(source.deleted_at) >= periods[0]!.start)) return false;
    const sub = this.db('billing_subscriptions').where({product_code:claim.productCode, provider:'apple',
      provider_environment:claim.environment, provider_subscription_id:claim.chainId});
    if (lock && this.db.client.config.client === 'pg') sub.forUpdate();
    const row = await sub.first();
    if (!row || Number(row.billing_account_id) !== claim.source ||
        (row.current_period_start && instant(row.current_period_start) > periods.at(-1)!.start)) return false;
    const otherClaim = await this.db('billing_apple_recoveries').where({product_code:claim.productCode,
      environment:claim.environment,chain_id:claim.chainId}).whereNot('destination_account',claim.destination).first();
    if (otherClaim) return false;
    if (gap) return anchoredRenewalGap(this.db, claim, plan, row, gap);
    for (let offset=0;offset<periods.length;offset+=200) {
      const batch=periods.slice(offset,offset+200),evidence=await this.periodEvidence(claim,batch,plan);
      if (!batch.every(p=>this.eligiblePeriod(claim,evidence.get(p.transaction)!))) return false;
    }
    return true;
  }

  private eligiblePeriod(claim: Claim, evidence: PeriodEvidence): boolean {
    const {prior,activations,delivered}=evidence;
    if (prior && (prior.status==='revoked' || Number(prior.account_id)!==claim.destination)) return false;
    if (activations.some(a=>Number(a.billing_account_id)!==claim.destination)) return false;
    // Missing legacy receipts alone do not prove missed service on a live owner.
    return claim.source!==claim.destination || Boolean(prior) || activations.length>0 || delivered;
  }

  private async periodEvidence(claim: Claim, periods: RecoveryPeriod[], plan: string): Promise<Map<string,PeriodEvidence>> {
    const evidence=new Map<string,PeriodEvidence>(periods.map(p=>[p.transaction,{activations:[],delivered:false}]));
    const bySource=new Map(periods.map(p=>[claim.environment+':'+p.transaction,p]));
    const key={product_code:claim.productCode,environment:claim.environment};
    const prior=await this.db(settlements).where(key).whereIn('transaction_id',periods.map(p=>p.transaction));
    for (const row of prior) evidence.get(String(row.transaction_id))!.prior=row;
    const active=await this.db('billing_product_events').where({product_code:claim.productCode,
      event_type:'subscription.activated',source_provider:'apple',source_resource_type:'transaction'})
      .whereIn('source_resource_id',[...bySource.keys()]);
    for (const row of active) {
      const period=bySource.get(String(row.source_resource_id));
      if (period && this.activationMatches(claim,period,plan,row)) evidence.get(period.transaction)!.activations.push(row);
    }
    const receipts=await this.db('billing_apple_deliveries').where({...key,account_id:claim.destination})
      .whereIn('transaction_id',periods.map(p=>p.transaction));
    const products=new Map(periods.map(p=>[p.transaction,p.product]));
    for (const row of receipts) if (products.get(String(row.transaction_id))===row.store_product_id)
      evidence.get(String(row.transaction_id))!.delivered=true;
    return evidence;
  }

  private receipt(claim: Claim, p: RecoveryPeriod) {
    return this.db('billing_apple_deliveries').where({...identity(claim,p.transaction),account_id:claim.destination,
      store_product_id:p.product}).first('transaction_id');
  }

  private async activation(claim: Claim, p: RecoveryPeriod, plan: string) {
    const rows = await this.db('billing_product_events').where({product_code:claim.productCode,
      event_type:'subscription.activated',source_provider:'apple',source_resource_type:'transaction',
      source_resource_id:claim.environment+':'+p.transaction});
    return rows.filter(row=>this.activationMatches(claim,p,plan,row));
  }

  private activationMatches(claim: Claim, p: RecoveryPeriod, plan: string, row: Record<string,unknown>): boolean {
    const event=parseJson<Record<string,unknown>>(row.payload_json,{});
    return event.subscriptionId===claim.chainId && event.activationTransactionId===p.transaction &&
      event.planCode===plan && event.status==='active';
  }

  private async uncoveredDuration(claim: Claim, p: RecoveryPeriod, plan: string) {
    const intervals: [number,number][] = [];
    for (const row of await this.activation(claim,p,plan)) {
      const event = parseJson<Record<string,string>>(row.payload_json,{});
      const end = Date.parse(event.currentPeriodEnd ?? '');
      if (!Number.isFinite(end)) conflict('Historical access duration is uncertain.', 'apple_recovery_review_required');
      intervals.push([p.start,end]);
    }
    const shared = {product_code:claim.productCode,billing_account_id:claim.destination,plan_code:plan};
    const grants = await this.db('billing_plan_access_grants').where(shared)
      .where('starts_at','<',new Date(p.end)).where('expires_at','>',new Date(p.start));
    for (const g of grants) intervals.push([instant(g.starts_at),Math.min(instant(g.expires_at),g.revoked_at ? instant(g.revoked_at) : Infinity)]);
    // A deleted Stripe subscription retains its nominal period end. Its terminal
    // update is an upper bound on access. A later duplicate may advance updated_at,
    // so also use the first accepted deletion recorded for this exact subscription.
    // Scheduled cancellations stay active. Reversible store refunds keep their slots.
    const clock = new WorkLeaseDao(this.db);
    const subscriptions = await this.db('billing_subscriptions').where(shared)
      .where(clock.timestampExpression('current_period_start'), '<', new Date(p.end))
      .where(clock.timestampExpression('current_period_end'), '>', new Date(p.start))
      .select('provider','status','provider_subscription_id',{
        since:clock.timestampExpression('current_period_start'), until:clock.timestampExpression('current_period_end'),
        changed:clock.timestampExpression('updated_at')
      });
    const deleted = new Map<string,number>();
    const terminated = subscriptions.filter(s => s.provider === 'stripe' && s.status === 'canceled');
    if (terminated.length) {
      const events = await this.db('billing_account_timeline_events').where({
        product_code:claim.productCode,billing_account_id:claim.destination,provider:'stripe',
        category:'subscription',event_type:'customer.subscription.deleted'
      }).whereIn('provider_resource_id',terminated.map(s => s.provider_subscription_id))
        .select('provider_resource_id',{at:clock.timestampExpression('event_time')});
      for (const event of events) {
        const id = event.provider_resource_id;
        if (event.at != null && Number.isFinite(instant(event.at)))
          deleted.set(id, Math.min(deleted.get(id) ?? Infinity, instant(event.at)));
      }
    }
    for (const sub of subscriptions) {
      let end = instant(sub.until);
      if (sub.provider === 'stripe' && sub.status === 'canceled') {
        if (sub.changed != null && Number.isFinite(instant(sub.changed))) end = Math.min(end,instant(sub.changed));
        end = Math.min(end,deleted.get(sub.provider_subscription_id) ?? Infinity);
      }
      intervals.push([instant(sub.since),end]);
    }
    let cursor = p.start, uncovered = 0;
    for (const [from,to] of intervals.sort((a,b)=>a[0]-b[0])) {
      if (to <= from || to <= cursor || from >= p.end) continue;
      uncovered += Math.max(0, from - cursor);
      cursor = Math.max(cursor, Math.min(to,p.end));
    }
    return uncovered + p.end - cursor;
  }

  async settle(claim: Claim, periods: RecoveryAllowance[], plan: string, token: string, authorizationEnd: Date | null, consumptionId: number | null) {
    const link = await this.db('billing_apple_account_links').where({billing_account_id:claim.destination,product_code:claim.productCode,
      provider_environment:claim.environment}).whereRaw('lower(app_account_token) = ?', [token.toLowerCase()]).first();
    if (!link) conflict('Apple account binding changed.', 'apple_recovery_review_required');
    const destination = await this.db('billing_accounts').where({id:claim.destination, product_code:claim.productCode}).first('external_account_id');
    const now = await new WorkLeaseDao(this.db).now();
    // Queue usable replacement intervals after existing access, never on top of one another.
    const shared = {product_code:claim.productCode,billing_account_id:claim.destination};
    // Reserve Apple-refunded slots through their original end: a verified reversal
    // can reinstate them, so subsequent settlements must not reuse that time.
    const grants = await this.db('billing_plan_access_grants').where(shared)
      .where(q=>{ q.where({status:'active'}).orWhere({status:'revoked',revocation_reason_code:'apple_refund_or_revocation'}); })
      .where('expires_at','>',now);
    const paid = await this.db('billing_subscriptions').where(shared)
      .where(q=>{ q.whereIn('status',['active','trialing']).orWhere(refunded=>{
        refunded.where({provider:'apple',status:'canceled'}).whereIn('raw_provider_status',['revoked','REFUND','REVOKE']);
      }); })
      .where(q => { q.whereNull('current_period_end').orWhere('current_period_end','>',now); });
    if (paid.some(sub => !sub.current_period_end)) conflict('Existing access has no verified end.', 'apple_recovery_review_required');
    const occupied = [...grants.map(g => [instant(g.starts_at),instant(g.expires_at)] as const),
      ...paid.map(s => [s.current_period_start ? instant(s.current_period_start) : 0,instant(s.current_period_end)] as const)]
      .sort((a,b)=>a[0]-b[0]);
    const covered: [number,number][] = [];
    for (const [from,to] of occupied) {
      const last = covered.at(-1);
      if (last && from <= last[1]) last[1] = Math.max(last[1],to);
      else covered.push([from,to]);
    }
    let cursor = now.getTime();
    const existingCredits=await new ApplePeriodCreditDao(this.db).findMany(claim,periods.map(p=>p.start),claim.destination);
    for (const p of periods) {
      if (await this.receipt(claim,p)) continue;
      const key = identity(claim,p.transaction);
      await this.db(settlements).insert({...key,chain_id:claim.chainId,account_id:claim.destination,status:'applied',test_consumption_id:consumptionId}).onConflict().ignore();
      const row = await this.db(settlements).where(key).first();
      if (row.status !== 'applied' || Number(row.account_id) !== claim.destination)
        conflict('The Apple period is no longer available.', 'apple_recovery_review_required');
      const duration = await this.uncoveredDuration(claim,p,plan);
      let accessGrantId=row.access_grant_id ? Number(row.access_grant_id) : null;
      if (duration) {
        let end = cursor + duration;
        for (const [from,to] of covered) {
          if (to <= cursor || from >= end) continue;
          cursor = to;
          end = cursor + duration;
        }
        if (authorizationEnd && end > authorizationEnd.getTime()) conflict('Tester authorization expires before fulfillment.', 'apple_recovery_unavailable');
        const grant = await new ReviewAccessDao(this.db).createPlanAccessGrant({
          productCode:claim.productCode,externalAccountId:String(destination.external_account_id),billingAccountId:claim.destination,planCode:plan,
          grantType:'support',storeContext:'app_store',startsAt:new Date(cursor),expiresAt:new Date(end),
          reasonCode:missedPurchaseReason,createdBySubject:'apple-purchase-fulfillment',
          idempotencyKey:'apple.missed.'+createHash('sha256').update(JSON.stringify(key)).digest('hex')
        });
        await this.db(settlements).where(key).update({access_grant_id:grant.id});
        accessGrantId=Number(grant.id);
        await persistRecoveryEvent(this.db,{productCode:claim.productCode,billingAccountId:claim.destination,
          eventType:'plan_access.changed',idempotencyKey:'plan_access.activated:'+grant.id+':1',
          source:{provider:'complimentary',resourceType:'plan_access_grant',resourceId:String(grant.id)},
          payload:{accountId:String(destination.external_account_id),planCode:plan,accessSource:'complimentary',
            accessGrantType:'support',accessExpiresAt:new Date(end).toISOString(),outcome:'activated'}});
        cursor = end;
      }
      if (p.grant) {
        const grant = p.grant.usePeriodEndAsExpiry ? {
          ...p.grant, expiresAt:new Date(cursor),
          metadata:{...p.grant.metadata, missedPeriodAccessEndsAt:new Date(cursor).toISOString()}
        } : p.grant;
        const source=existingCredits.get(p.start)?.source_id;
        if (source && accessGrantId) await new UsageDao(this.db).rescheduleIncludedCreditAllowance({
          productCode:claim.productCode,billingAccountId:claim.destination,grantId:Number(existingCredits.get(p.start)!.id),
          replacementAccessGrantId:accessGrantId});
        await grantCreditsWithHistory(this.db,source ? {...grant,sourceId:String(source)} : grant);
      }
      await this.db('billing_apple_deliveries').insert({...key,account_id:claim.destination,store_product_id:p.product});
    }
  }

  async reinstate(chain: Chain, transaction: string, start: number) {
    const key = identity(chain,transaction);
    const row = await this.db(settlements).where(key).first();
    if (!row || row.status !== 'revoked') return;
    // An unfulfilled refund marker has no benefit or owner to restore.
    if (!row.account_id) { await this.db(settlements).where(key).delete(); return; }
    const account = await this.db('billing_accounts').where({id:row.account_id,product_code:chain.productCode}).first();
    if (!account || account.deleted_at || account.deletion_requested_at || account.deletion_operation_id) return;
    const sourceId=await new ApplePeriodCreditDao(this.db).sourceId(chain,Number(row.account_id),start);
    if (sourceId) await new UsageDao(this.db).reinstateUnspentBySource({productCode:chain.productCode,billingAccountId:Number(row.account_id),
      sourceProvider:'apple',sourceType:'subscription',sourceId});
    if (row.access_grant_id) {
      const grant = await this.db('billing_plan_access_grants').where({id:row.access_grant_id}).first();
      const now = await new WorkLeaseDao(this.db).now();
      if (grant?.status === 'revoked' && grant.revocation_reason_code === 'apple_refund_or_revocation' &&
          new Date(grant.expires_at) > now) {
        const version = Number(grant.version)+1;
        await this.db('billing_plan_access_grants').where({id:grant.id,version:grant.version}).update({status:'active',
          revoked_at:null,revoked_by_subject:null,revocation_reason_code:null,version,updated_at:this.db.fn.now()});
        await persistRecoveryEvent(this.db,{productCode:chain.productCode,billingAccountId:Number(row.account_id),
          eventType:'plan_access.changed',idempotencyKey:'plan_access.reinstated:'+grant.id+':'+version,
          source:{provider:'complimentary',resourceType:'plan_access_grant',resourceId:String(grant.id)},
          payload:{accountId:String(account.external_account_id),planCode:String(grant.plan_code),accessSource:'complimentary',
            accessGrantType:String(grant.grant_type),accessExpiresAt:new Date(grant.expires_at).toISOString(),outcome:'reinstated'}});
      }
    }
    await this.db(settlements).where(key).update({status:'applied'});
  }

  async revoke(chain: Chain, transaction: string, start: number, trackUnseen: boolean) {
    const key = identity(chain,transaction);
    if (trackUnseen) await this.db(settlements).insert({...key,chain_id:chain.chainId,status:'revoked'}).onConflict().ignore();
    const query = this.db(settlements).where(key);
    if (this.db.client.config.client === 'pg') query.forUpdate();
    const row = await query.first();
    if (!row || row.status === 'revoked') return;
    if (row.access_grant_id) {
      const grant = await this.db('billing_plan_access_grants').where({id:row.access_grant_id}).first();
      if (grant?.status === 'active') {
        const revoked = await new ReviewAccessDao(this.db).revokePlanAccessGrantForProviderRefund({
          id:Number(grant.id),expectedVersion:Number(grant.version),actorSubject:'apple',reasonCode:'apple_refund_or_revocation'
        });
        if (!revoked) conflict('Replacement access changed during revocation.', 'apple_recovery_conflict');
        const account = await this.db('billing_accounts').where({id:row.account_id,product_code:chain.productCode}).first('external_account_id');
        await persistRecoveryEvent(this.db,{productCode:chain.productCode,billingAccountId:Number(row.account_id),
          eventType:'plan_access.changed',idempotencyKey:'plan_access.revoked:'+revoked.id+':'+revoked.version,
          source:{provider:'complimentary',resourceType:'plan_access_grant',resourceId:String(revoked.id)},
          payload:{accountId:String(account.external_account_id),planCode:String(revoked.plan_code),accessSource:'complimentary',
            accessGrantType:String(revoked.grant_type),accessExpiresAt:new Date(revoked.expires_at as string | Date).toISOString(),outcome:'revoked'}});
      }
    }
    const sourceId=await new ApplePeriodCreditDao(this.db).sourceId(chain,Number(row.account_id),start);
    if (sourceId) await new UsageDao(this.db).revokeUnspentBySource({productCode:chain.productCode,billingAccountId:Number(row.account_id),
      sourceProvider:'apple',sourceType:'subscription',sourceId,reason:'Apple period revoked'});
    await this.db(settlements).where(key).update({status:'revoked'});
  }
}
