import type { Knex } from 'knex';
import { parseJson } from '../../../../db/knex.js';
import { belongsToSubscription, subscriptionCreditSourceId } from '../../../usage/domain/SubscriptionCreditSourceIdentity.js';
import type { Chain } from '../../domain/AppleRecoveryRepository.js';
import { conflict } from '../../../../http/errors.js';
import { lockAppleRecoveryChain } from './AppleRecoveryLock.js';

interface RevocationPeriod { transaction: string; start?: number | undefined }
type DatedPeriod = RevocationPeriod & { start: number };
const hasStart = (period: RevocationPeriod): period is DatedPeriod => period.start !== undefined && Number.isFinite(period.start);

export class ApplePeriodRevocationDao {
  constructor(private readonly db: Knex | Knex.Transaction) {}

  async preserveCurrentRefund(chain: Chain): Promise<void> {
    const row=await this.db('billing_subscriptions').where({product_code:chain.productCode,provider:'apple',
      provider_environment:chain.environment,provider_subscription_id:chain.chainId}).first();
    if (!row || !this.isRefund(row)) return;
    const metadata=parseJson<Record<string,unknown>>(row.metadata_json,{});
    const reference=String(metadata.sourceTransactionId ?? ''),prefix=chain.environment+':';
    const transaction=reference.startsWith(prefix) ? reference.slice(prefix.length) : '';
    if (!transaction || transaction.length > 128)
      conflict('Legacy Apple refund identity requires review before replacing subscription state.','apple_recovery_review_required');
    const key={product_code:chain.productCode,environment:chain.environment,transaction_id:transaction};
    const financial=await this.db('billing_apple_period_financial_events').where(key).first('state');
    if (financial?.state === 'reversed') return;
    const existing=await this.db('billing_apple_missed_periods').where(key).first('status');
    if (existing && existing.status !== 'revoked')
      conflict('Legacy refund conflicts with fulfilled replacement access.','apple_recovery_review_required');
    // Caller holds the chain lock and fences execution authority before commit.
    await this.db('billing_apple_missed_periods').insert({...key,chain_id:chain.chainId,status:'revoked'}).onConflict().ignore();
  }

  async revoked(chain: Chain, transaction: string, periodStart?: number): Promise<boolean> {
    return (await this.revokedTransactions(chain,[{transaction,start:periodStart}])).has(transaction);
  }

  // Evidence-only callers already hold a consistent snapshot; mutation callers retain revoked()/revokedTransactions().
  async revokedInSnapshot(chain: Chain, transaction: string, periodStart?: number): Promise<boolean> {
    if (!this.db.isTransaction) throw new Error('Snapshot revocation reads require an existing transaction.');
    return (await this.collectRevocations(chain,[{transaction,start:periodStart}])).has(transaction);
  }

  async revokedTransactions(chain: Chain, periods: readonly RevocationPeriod[]): Promise<Set<string>> {
    if (this.db.isTransaction) {
      await lockAppleRecoveryChain(this.db as Knex.Transaction,chain);
      return this.collectRevocations(chain,periods);
    }
    // A marker can replace legacy row evidence concurrently. Read both from one
    // snapshot without blocking fulfillment or writing during resolution.
    const options=this.db.client.config.client === 'pg' ? {isolationLevel:'repeatable read' as const,readOnly:true} : undefined;
    return this.db.transaction(db=>new ApplePeriodRevocationDao(db).collectRevocations(chain,periods),options);
  }

  private async collectRevocations(chain: Chain, periods: readonly RevocationPeriod[]): Promise<Set<string>> {
    const revoked=new Set<string>();
    for (let offset=0;offset<periods.length;offset+=200)
      for (const transaction of await this.revokedBatch(chain,periods.slice(offset,offset+200))) revoked.add(transaction);
    return revoked;
  }

  private async revokedBatch(chain: Chain, periods: readonly RevocationPeriod[]): Promise<Set<string>> {
    const ids=periods.map(period=>period.transaction),key={product_code:chain.productCode,environment:chain.environment};
    const markers=await this.db('billing_apple_missed_periods').where({...key,status:'revoked'}).whereIn('transaction_id',ids);
    const financial=await this.db('billing_apple_period_financial_events').where(key).whereIn('transaction_id',ids);
    const states=new Map<string,string>(financial.map(row=>[String(row.transaction_id),String(row.state)]));
    const revoked=new Set<string>(markers.map(row=>String(row.transaction_id)));
    for (const row of financial) if (row.state === 'revoked') revoked.add(String(row.transaction_id));
    const unresolved=periods.filter(period=>!revoked.has(period.transaction) && !states.has(period.transaction)).filter(hasStart);
    if (!unresolved.length) return revoked;
    const subscription=await this.db('billing_subscriptions').where({product_code:chain.productCode,provider:'apple',
      provider_environment:chain.environment,provider_subscription_id:chain.chainId}).first();
    const sources=unresolved.flatMap(period=>this.creditSources(chain,period.start));
    const grants=await this.db('billing_credit_grants').where({product_code:chain.productCode,source_provider:'apple',
      source_type:'subscription',status:'revoked'}).whereIn('source_id',sources);
    const credits=new Map<string,Record<string,unknown>[]>(sources.map(source=>[source,[]]));
    for (const grant of grants) credits.get(String(grant.source_id))!.push(grant);
    for (const period of unresolved)
      if (this.legacyRevoked(chain,period,subscription,credits)) revoked.add(period.transaction);
    return revoked;
  }

  private legacyRevoked(chain: Chain, period: DatedPeriod, subscription: Record<string,unknown> | undefined,
    credits: Map<string,Record<string,unknown>[]>): boolean {
    const start=subscription?.current_period_start;
    const current=start !== undefined && start !== null && new Date(start as string | Date).getTime() === period.start;
    return Boolean(current && this.isRefund(subscription!)) || this.revokedCredits(chain,period.start,credits);
  }

  private isRefund(row: Record<string,unknown>): boolean {
    const metadata=parseJson<Record<string,unknown>>(row.metadata_json,{});
    return ['REFUND','REVOKE','REVOKED'].includes(String(row.raw_provider_status).toUpperCase()) ||
      ['REFUND','REVOKE'].includes(String(metadata.lifecycleType).toUpperCase());
  }

  private creditSources(chain: Chain, start: number): string[] {
    const identity={provider:'apple',providerEnvironment:chain.environment,providerSubscriptionId:chain.chainId};
    const periodKey=new Date(start).toISOString();
    return [subscriptionCreditSourceId({...identity,periodKey}),'apple:'+chain.chainId+':'+periodKey];
  }

  private revokedCredits(chain: Chain, start: number, credits: Map<string,Record<string,unknown>[]>): boolean {
    const identity={provider:'apple',providerEnvironment:chain.environment,providerSubscriptionId:chain.chainId};
    const rows=this.creditSources(chain,start).flatMap(source=>credits.get(source) ?? []);
    return rows.some(row=>{
      const metadata=parseJson<Record<string,unknown>>(row.metadata_json,{});
      return /^Apple (REFUND|REVOKE)\b/.test(String(metadata.revokedReason)) &&
        belongsToSubscription({...identity,sourceProvider:'apple',sourceId:String(row.source_id),metadata});
    });
  }
}
