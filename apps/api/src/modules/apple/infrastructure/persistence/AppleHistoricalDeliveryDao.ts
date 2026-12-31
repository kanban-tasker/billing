import type { Knex } from 'knex';
import { parseJson } from '../../../../db/knex.js';
import type { Chain } from '../../domain/AppleRecoveryRepository.js';
import type { RecoveryPeriod } from '../../domain/AppleRecoveryHistory.js';
import { ApplePeriodCreditDao } from './ApplePeriodCreditDao.js';
import { ApplePeriodRevocationDao } from './ApplePeriodRevocationDao.js';

interface LegacyDelivery {
  activation: Record<string,unknown>;
  grant: Record<string,unknown>;
  payload: Record<string,unknown>;
}

// Completion acknowledgement is evidence-only: it never restores or transfers benefits.
export class AppleHistoricalDeliveryDao {
  constructor(private readonly db: Knex | Knex.Transaction) {}

  async historicallyDelivered(chain: Chain, account: number, transaction: string, start: number, plan: string): Promise<boolean> {
    if (await new ApplePeriodRevocationDao(this.db).revoked(chain,transaction,start)) return false;
    return Boolean(await this.legacyDelivery(chain,account,transaction,start,plan));
  }

  async deletedOwnerDelivered(chain: Chain, destination: number, period: RecoveryPeriod, plan: string): Promise<boolean> {
    if (this.db.isTransaction) return this.deletedOwnerSnapshot(chain,destination,period,plan);
    const options=this.db.client.config.client==='pg' ? {isolationLevel:'repeatable read' as const,readOnly:true} : undefined;
    return this.db.transaction(db=>new AppleHistoricalDeliveryDao(db).deletedOwnerSnapshot(chain,destination,period,plan),options);
  }

  private async deletedOwnerSnapshot(chain: Chain, destination: number, period: RecoveryPeriod, plan: string): Promise<boolean> {
    const subscription=await this.db('billing_subscriptions').where({product_code:chain.productCode,provider:'apple',
      provider_environment:chain.environment,provider_subscription_id:chain.chainId}).first('billing_account_id');
    const source=await this.fulfillmentOwner(chain,period);
    if (source===undefined || source===destination ||
      ![source,destination].includes(Number(subscription?.billing_account_id))) return false;
    const deletedAt=await this.completedDeletion(chain,source,destination);
    if (deletedAt===undefined || !this.servedPeriod(period,deletedAt)) return false;
    if (await new ApplePeriodRevocationDao(this.db).revokedInSnapshot(chain,period.transaction,period.start)) return false;
    return this.fulfilledBeforeDeletion(chain,source,period,plan,deletedAt);
  }

  private async fulfillmentOwner(chain: Chain, period: RecoveryPeriod): Promise<number | undefined> {
    const receipts=await this.db('billing_apple_deliveries').where({product_code:chain.productCode,
      environment:chain.environment,transaction_id:period.transaction}).select('account_id');
    const activations=await this.db('billing_product_events').where({product_code:chain.productCode,
      event_type:'subscription.activated',source_provider:'apple',source_resource_type:'transaction',
      source_resource_id:chain.environment+':'+period.transaction}).select('billing_account_id');
    const owners=new Set([...receipts.map(row=>Number(row.account_id)),...activations.map(row=>Number(row.billing_account_id))]);
    if (owners.size!==1) return undefined;
    const source=[...owners][0];
    return source!==undefined && Number.isSafeInteger(source) && source>0 ? source : undefined;
  }

  private async completedDeletion(chain: Chain, source: number, destination: number): Promise<number | undefined> {
    const accounts=await this.db('billing_accounts').where({product_code:chain.productCode}).whereIn('id',[source,destination]);
    const previous=accounts.find(row=>Number(row.id)===source),current=accounts.find(row=>Number(row.id)===destination);
    if (!previous?.deleted_at || !current || this.deletionPending(previous) || this.deletionPending(current) || current.deleted_at) return undefined;
    const deletedAt=this.timestamp(previous.deleted_at);
    return Number.isFinite(deletedAt) ? deletedAt : undefined;
  }

  private servedPeriod(period: RecoveryPeriod, deletedAt: number): boolean {
    return Number.isFinite(period.start) && Number.isFinite(period.end) && period.start>0 &&
      period.start<deletedAt && period.end>period.start && period.end<=Date.now();
  }

  private async fulfilledBeforeDeletion(chain: Chain, source: number, period: RecoveryPeriod, plan: string, deletedAt: number): Promise<boolean> {
    const receipts=await this.db('billing_apple_deliveries').where({product_code:chain.productCode,environment:chain.environment,
      transaction_id:period.transaction});
    if (receipts.some(row=>Number(row.account_id)!==source || row.store_product_id!==period.product)) return false;
    // Exact receipts commit only after fulfillment; no receipt or benefit is created here.
    if (receipts.length) return true;
    const evidence=await this.legacyDelivery(chain,source,period.transaction,period.start,plan);
    if (!evidence || !this.recordedBefore(evidence.activation.created_at,deletedAt) ||
      !this.recordedBefore(evidence.grant.created_at,deletedAt)) return false;
    if (!['active','expired'].includes(String(evidence.grant.status)) ||
      evidence.payload.currentPeriodEnd!==new Date(period.end).toISOString()) return false;
    if (this.timestamp(evidence.grant.period_start)!==period.start || this.timestamp(evidence.grant.period_end)!==period.end) return false;
    const grant=await new ApplePeriodCreditDao(this.db).findMany(chain,[period.start]);
    return Number(grant.get(period.start)?.billing_account_id)===source;
  }

  private async legacyDelivery(chain: Chain, account: number, transaction: string, start: number, plan: string): Promise<LegacyDelivery | undefined> {
    const activation=await this.db('billing_product_events').where({product_code:chain.productCode,billing_account_id:account,
      event_type:'subscription.activated',source_provider:'apple',source_resource_type:'transaction',
      source_resource_id:chain.environment+':'+transaction}).first();
    if (!activation) return undefined;
    const payload=parseJson<Record<string,unknown>>(activation.payload_json,{});
    if (payload.activationTransactionId!==transaction || payload.subscriptionId!==chain.chainId || payload.planCode!==plan ||
      payload.status!=='active' || payload.currentPeriodStart!==new Date(start).toISOString()) return undefined;
    const grant=await new ApplePeriodCreditDao(this.db).find(chain,account,start);
    return grant && Number(grant.original_amount)>0 ? {activation,grant,payload} : undefined;
  }

  private deletionPending(account: Record<string,unknown>): boolean {
    return Boolean(account.deletion_requested_at || account.deletion_operation_id);
  }

  private recordedBefore(value: unknown, deletedAt: number): boolean {
    const time=this.timestamp(value);
    const sqliteSeconds=typeof value==='string' && String(this.db.client.config.client).includes('sqlite') &&
      /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(value);
    // A coarse timestamp describes a whole bucket; overlapping deletion cannot establish prior delivery.
    return Number.isFinite(time) && time+(sqliteSeconds ? 1000 : 1)<=deletedAt;
  }

  private timestamp(value: unknown): number {
    if (value instanceof Date) return value.getTime();
    if (typeof value==='number') return new Date(value).getTime();
    if (typeof value!=='string') return Number.NaN;
    // SQLite CURRENT_TIMESTAMP is UTC but omits an offset; never interpret it in the host timezone.
    const sqliteUtc=String(this.db.client.config.client).includes('sqlite') &&
      /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value);
    return Date.parse(sqliteUtc ? value.replace(' ','T')+'Z' : value);
  }
}
