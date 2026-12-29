import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { subscriptionCreditSourceId } from '../../../usage/domain/SubscriptionCreditSourceIdentity.js';
import type { RecoveryPeriod } from '../../domain/AppleRecoveryHistory.js';
import type { Claim } from '../../domain/AppleRecoveryRepository.js';
import { missedTestReasonPrefix } from '../../../review-access/domain/ReviewAccessOptions.js';

const provider = { provider: 'apple', provider_environment: 'sandbox' };

// The signed history begins at the latest PURCHASE and includes all consecutive
// renewals. A renewal cannot start an authorization. Check the purchase's time
// against *all* historical authorities, including revoked and exhausted ones.
export async function declinedSandboxSequence(db: Knex.Transaction, claim: Claim, periods: RecoveryPeriod[],
  plan: string, bundle: string, token: string): Promise<boolean> {
  const first = periods[0], last = periods.at(-1);
  if (process.env.APP_ENVIRONMENT !== 'staging' || !db.isTransaction || claim.environment !== 'sandbox' ||
      claim.source !== claim.destination || !claim.chainId || !first || !last || periods.length > 1000 ||
      !token || !bundle || !first.product || new Set(periods.map(p => p.transaction)).size !== periods.length ||
      periods.some((p, i) => !p.transaction || p.transaction === claim.chainId || p.product !== first.product ||
        !Number.isSafeInteger(p.start) || !Number.isSafeInteger(p.end) || p.start <= 0 || p.end <= p.start ||
        (i > 0 && periods[i - 1]!.end !== p.start))) return false;

  const clock = new WorkLeaseDao(db);
  if (!(last.end <= (await clock.now()).getTime())) return false;
  const product = { product_code: claim.productCode };
  const owner = { ...product, billing_account_id: claim.destination };
  const key = { ...product, environment: 'sandbox' };
  if (!await db('billing_accounts').where({ ...product, id: claim.destination })
        .whereNull('deleted_at').whereNull('deletion_requested_at').whereNull('deletion_operation_id').first('id') ||
      !await db('billing_apple_account_links').where({ ...owner, provider_environment: 'sandbox',
        bundle_id: bundle, app_account_token: token }).first('id') ||
      await db('billing_apple_recoveries').where({ ...key, chain_id: claim.chainId }).first('id')) return false;
  const subscription = await db('billing_subscriptions').where({ ...provider, ...owner,
    provider_subscription_id: claim.chainId, plan_code: plan })
    .first('id', { end: clock.timestampExpression('current_period_end') });
  if (!subscription?.end || !(Number(subscription.end) < first.start)) return false;
  if (!await neverAdmissible(db, claim, first, Number(subscription.id))) return false;

  // No proof of a conflicting claim or of any service on this sequence, even
  // under another owner or a legacy grant identity, may be discarded.
  for (let offset = 0; offset < periods.length; offset += 200) {
    const batch = periods.slice(offset, offset + 200);
    const ids = batch.map(p => p.transaction);
    for (const name of ['billing_apple_deliveries', 'billing_apple_missed_periods',
      'billing_apple_recovery_operations', 'billing_apple_period_financial_events']) {
      if (await db(name).where(key).whereIn('transaction_id', ids).first('transaction_id')) return false;
    }
    if (await db('billing_product_events').where({ ...product, source_provider: 'apple',
      event_type: 'subscription.activated', source_resource_type: 'transaction' })
      .whereIn('source_resource_id', ids.map(id => 'sandbox:' + id)).first('source_resource_id')) return false;
    const sources = batch.flatMap(p => {
      const periodKey = new Date(p.start).toISOString();
      return [subscriptionCreditSourceId({ provider: 'apple', providerEnvironment: 'sandbox',
        providerSubscriptionId: claim.chainId, periodKey }), 'apple:' + claim.chainId + ':' + periodKey];
    });
    if (await db('billing_credit_grants').where({ ...product, source_provider: 'apple' })
      .whereIn('source_id', sources).first('id')) return false;
  }
  return true;
}

async function neverAdmissible(db: Knex.Transaction, claim: Claim, purchase: RecoveryPeriod, subscription: number) {
  const clock = new WorkLeaseDao(db);
  const product = { product_code: claim.productCode, billing_account_id: claim.destination };
  const rights = { ...provider, provider_product_id: purchase.product, purchase_kind: 'subscription' };
  const chainKey = createHash('sha256').update('apple:sandbox:' + claim.chainId).digest('hex');
  const prefix = chainKey + ':purchase:';
  const claims = await db('billing_test_purchase_consumptions').where(provider)
    .where(q => { q.where('provider_transaction_key', chainKey).orWhere('provider_transaction_key', 'like', prefix + '%'); })
    .select('*', { issued: clock.timestampExpression('created_at') });
  // The original grant and any replacements must all be finalized on this
  // subscription and over before this repurchase. First purchases are excluded.
  if (!claims.some(c => c.provider_transaction_key === chainKey) ||
      claims.some(c => Number(c.billing_account_id) !== claim.destination || Number(c.subscription_id) !== subscription ||
        c.provider_product_id !== purchase.product || c.purchase_kind !== 'subscription' || c.purchase_id != null ||
        !c.issued || !(Number(c.issued) < purchase.start))) return false;
  const authorities = await db('billing_test_purchase_authorizations').where({ ...product, ...rights })
    .whereRaw('substr(??, 1, ?) <> ?', ['reason_code', missedTestReasonPrefix.length, missedTestReasonPrefix])
    .select('id', { issued: clock.timestampExpression('created_at'), from: clock.timestampExpression('valid_from'),
      until: clock.timestampExpression('expires_at') });
  for (const row of authorities) {
    if (![row.issued, row.from, row.until].every(t => t != null && Number.isFinite(Number(t))) ||
        Number(row.from) >= Number(row.until)) return false;
    if (Number(row.issued) <= purchase.start && Number(row.from) <= purchase.start &&
        Number(row.until) > purchase.start) return false;
  }
  return claims.every(c => authorities.some(a => Number(a.id) === Number(c.authorization_id) &&
    Number(a.until) <= purchase.start));
}
