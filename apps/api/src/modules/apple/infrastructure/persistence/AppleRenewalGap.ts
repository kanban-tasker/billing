import type { Knex } from 'knex';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { parseJson } from '../../../../db/knex.js';
import type { Claim, RenewalGap } from '../../domain/AppleRecoveryRepository.js';
import type { RecoveryPeriod } from '../../domain/AppleRecoveryHistory.js';
import { ApplePeriodCreditDao } from './ApplePeriodCreditDao.js';

// Paid service is persisted atomically with its receipt. The subscription's last
// accepted interval is monotonic. A receipt and independent activation or grant
// evidence anchor the signed history. A missing legacy receipt by itself proves nothing.
export async function anchoredRenewalGap(db: Knex.Transaction, claim: Claim, plan: string,
  row: Record<string, unknown>, gap: RenewalGap): Promise<boolean> {
  const { history, target } = gap;
  if (claim.source !== claim.destination || row.plan_code !== plan || !row.current_period_start ||
      !row.current_period_end || !history.length || history.length > 1000 ||
      new Set(history.map(p => p.transaction)).size !== history.length) return false;
  const priorStart = new Date(row.current_period_start as string | Date | number).getTime();
  const priorEnd = new Date(row.current_period_end as string | Date | number).getTime();
  const anchor = history.find(p => p.start === priorStart);
  const index = history.findIndex(p => p.transaction === target.transaction);
  if (!anchor || index < 1 || !samePeriod(history[index]!, target) || priorStart >= target.start ||
      !Number.isFinite(priorEnd) || priorEnd <= priorStart || priorEnd > anchor.end ||
      (claim.environment === 'production' && priorEnd !== anchor.end)) return false;
  if (history.some((p, i) => p.product !== target.product || !Number.isSafeInteger(p.start) ||
      !Number.isSafeInteger(p.end) || p.end <= p.start || (i > 0 && p.start !== history[i - 1]!.end))) return false;
  const product = { product_code: claim.productCode };
  const key = { ...product, environment: claim.environment };
  const account = { ...product, billing_account_id: claim.destination };
  const reference = (p: RecoveryPeriod) => claim.environment + ':' + p.transaction;
  if (parseJson<{sourceTransactionId?: string}>(row.metadata_json, {}).sourceTransactionId !== reference(anchor) ||
      await db('billing_apple_recoveries').where({ ...key, chain_id: claim.chainId }).first() ||
      !await db('billing_apple_deliveries').where({ ...key, transaction_id: anchor.transaction,
        account_id: claim.destination, store_product_id: anchor.product }).first()) return false;
  const events = db('billing_product_events').where({ ...product, event_type: 'subscription.activated',
    source_provider: 'apple', source_resource_type: 'transaction' });
  // Renewing an active subscription does not emit another activation.
  // Corroborate the previous receipt with its recorded allowance in that case.
  const activation = await events.clone().where({ source_resource_id: reference(anchor) });
  if (!activation.length) {
    const credit = await new ApplePeriodCreditDao(db).find(claim, claim.destination, anchor.start);
    if (!credit || !['active','expired'].includes(String(credit.status)) ||
        new Date(credit.period_start as Date).getTime() !== priorStart ||
        new Date(credit.period_end as Date).getTime() !== priorEnd ||
        parseJson<{planCode?: string}>(credit.metadata_json, {}).planCode !== plan) return false;
  } else {
    if (activation.length !== 1 || Number(activation[0].billing_account_id) !== claim.destination) return false;
    const data = parseJson<Record<string,string>>(activation[0].payload_json, {});
    if (data.subscriptionId !== claim.chainId || data.activationTransactionId !== anchor.transaction ||
        data.planCode !== plan || data.status !== 'active' || Date.parse(data.currentPeriodStart ?? '') !== priorStart ||
        Date.parse(data.currentPeriodEnd ?? '') !== priorEnd) return false;
  }
  // Neither old allowance aliases nor later manual compensation may be ignored.
  // Existing partially fulfilled purchases keep their separate recovery rules.
  const exact = { ...key, transaction_id: target.transaction };
  if (await db('billing_apple_deliveries').where(exact).first() ||
      await db('billing_apple_missed_periods').where(exact).first() ||
      await db('billing_apple_period_financial_events').where(exact).first() ||
      await events.clone().where({ source_resource_id: reference(target) }).first() ||
      await new ApplePeriodCreditDao(db).find(claim, claim.destination, target.start)) return false;
  const start = new Date(target.start);
  const clock = new WorkLeaseDao(db);
  if (await db('billing_plan_access_grants').where({ ...account, grant_type: 'support' })
        .where(clock.timestampExpression('created_at'), '>=', start).whereNot('created_by_subject', 'apple-purchase-fulfillment').first() ||
      await db('billing_credit_grants').where(account).where(q => {
        q.whereIn('grant_type', ['admin_grant','promo']).where(clock.timestampExpression('created_at'),'>=',start)
          .orWhere(group => { group.where({source_provider:'apple',source_type:'subscription'})
            .where(clock.timestampExpression('period_start'), '=', start); });
      }).first()) return false;
  return true;
}

export function samePeriod(left: RecoveryPeriod, right: RecoveryPeriod): boolean {
  return left.transaction === right.transaction && left.product === right.product &&
    left.start === right.start && left.end === right.end;
}
