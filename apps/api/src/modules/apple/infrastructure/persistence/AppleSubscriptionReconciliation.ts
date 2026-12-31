import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import type { JWSRenewalInfoDecodedPayload, JWSTransactionDecodedPayload } from '@apple/app-store-server-library';
import { parseJson, stringifyJson } from '../../../../db/knex.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { missedTestReasonPrefix } from '../../../review-access/domain/ReviewAccessOptions.js';
import type { AppleReconciliationResult, AppleSubscriptionObservation } from '../../domain/AppleSubscriptionObservation.js';
import { ApplePeriodFinancialDao } from './ApplePeriodFinancialDao.js';
import { ApplePeriodRevocationDao } from './ApplePeriodRevocationDao.js';
import { fulfillAppleSubscription } from './AppleSubscriptionFulfillment.js';
import { persistRecoveryEvent } from './RecoveryProductEvents.js';

const review = { outcome: 'review' } as const;
const stale = { outcome: 'stale' } as const;
const time = (value: unknown) => value == null ? Number.NaN : new Date(value as Date).getTime();
type StoredMetadata = {
  transaction?: JWSTransactionDecodedPayload;
  renewalInfo?: JWSRenewalInfoDecodedPayload;
  sourceTransactionId?: string;
};

// A scheduled check must never spend a fresh test permission. Only the latest
// ordinary, finalized claim for this exact subscription can cover a renewal.
async function sandboxEnd(db: Knex.Transaction, input: AppleSubscriptionObservation,
  subscription: number, priorStart: number): Promise<number | undefined> {
  const tx = input.snapshot.verified.transaction;
  const key = createHash('sha256').update('apple:sandbox:' + input.chainId).digest('hex');
  const prefix = key + ':purchase:';
  const claims = db('billing_test_purchase_consumptions as c')
    .join('billing_test_purchase_authorizations as a', 'c.authorization_id', 'a.id')
    .where({ 'c.provider': 'apple', 'c.provider_environment': 'sandbox' })
    .where(q => { q.where('c.provider_transaction_key', key).orWhere('c.provider_transaction_key', 'like', prefix + '%'); })
    .orderBy('c.id', 'desc');
  // Revocation can update the authorization directly. Lock it together with
  // the finalized claim, and evaluate its deadline only after any wait.
  if (db.client.config.client === 'pg') claims.forUpdate();
  const row = await claims.first('c.*', 'a.product_code', 'a.provider as provider_name',
      'a.billing_account_id as owner', 'a.provider_environment as environment', 'a.purchase_kind as kind',
      'a.provider_product_id as sku', 'a.reason_code', 'a.status', 'a.revoked_at', 'a.valid_from', 'a.expires_at',
      'a.created_at as issued');
  if (!row || Number(row.owner) !== input.billingAccountId || Number(row.billing_account_id) !== input.billingAccountId ||
      Number(row.subscription_id) !== subscription || row.purchase_id != null || row.product_code !== input.productCode ||
      row.provider_name !== 'apple' || row.environment !== 'sandbox' || row.kind !== 'subscription' ||
      row.purchase_kind !== 'subscription' || row.sku !== tx.productId || row.provider_product_id !== tx.productId ||
      !row.reason_code || String(row.reason_code).startsWith(missedTestReasonPrefix) ||
      !(time(row.valid_from) <= priorStart) || !(time(row.issued) <= priorStart) ||
      !(time(row.expires_at) > priorStart)) return;
  if (row.provider_transaction_key !== key) {
    if (!input.allowReplacementClaim) return;
    const match = /^(\d+):[a-f0-9]{64}$/.exec(String(row.provider_transaction_key).slice(prefix.length));
    if (!match || !(Number(match[1]) <= priorStart)) return;
  }
  // An expired permission cannot extend paid time or fund a renewal. It
  // still identifies the recorded period when Apple confirms its expiry.
  const now = (await new WorkLeaseDao(db).now()).getTime();
  if (![2,5].includes(input.snapshot.status) && (row.status !== 'active' || row.revoked_at || !(time(row.expires_at) > now))) return;
  return Math.min(time(row.expires_at), tx.expiresDate!);
}

// The caller holds the advisory chain lock. The candidate is only a hint. Match
// it to the signed period again before touching the subscription or any grant.
export async function reconcileAppleObservation(db: Knex.Transaction,
  input: AppleSubscriptionObservation): Promise<AppleReconciliationResult> {
  const { productCode, billingAccountId, chainId, environment, planCode, priorTransaction, snapshot, renewal } = input;
  const { transaction: tx, signedTransactionInfo } = snapshot.verified;
  const owner = { product_code: productCode, billing_account_id: billingAccountId };
  const accountQuery = db('billing_accounts').where({ id: billingAccountId, product_code: productCode })
    .whereNull('deleted_at').whereNull('deletion_requested_at').whereNull('deletion_operation_id');
  if (db.client.config.client === 'pg') accountQuery.forUpdate();
  const account = await accountQuery.first('external_account_id');
  if (!account || !await db('billing_apple_account_links').where({ ...owner, provider_environment: environment,
    app_account_token: tx.appAccountToken!, bundle_id: tx.bundleId! }).first('id')) return review;
  const query = db('billing_subscriptions').where({ ...owner, provider: 'apple', provider_environment: environment,
    provider_subscription_id: chainId, plan_code: planCode });
  if (db.client.config.client === 'pg') query.forUpdate();
  const row = await query.first();
  if (!row) return stale;
  const stored = parseJson<StoredMetadata>(row.metadata_json, {});
  const prior = stored.transaction;
  if (!prior || prior.transactionId !== priorTransaction || stored.sourceTransactionId !== environment + ':' + priorTransaction)
    return stale;
  const priorStart = time(row.current_period_start), priorEnd = time(row.current_period_end);
  if (prior.originalTransactionId !== chainId || prior.purchaseDate !== priorStart || !prior.expiresDate ||
      !(priorEnd > priorStart && priorEnd <= prior.expiresDate) || prior.productId !== tx.productId ||
      prior.subscriptionGroupIdentifier !== tx.subscriptionGroupIdentifier ||
      prior.appAccountToken?.toLowerCase() !== tx.appAccountToken!.toLowerCase() ||
      !await db('billing_apple_deliveries').where({ product_code: productCode, environment,
        account_id: billingAccountId, transaction_id: priorTransaction, store_product_id: tx.productId! }).first('transaction_id'))
    return review;

  const start = tx.purchaseDate!, transaction = tx.transactionId!, same = transaction === priorTransaction;
  if (start < priorStart || (start === priorStart && !same)) return stale;
  if (same && (start !== priorStart || tx.expiresDate !== prior.expiresDate)) return review;
  let end = same ? priorEnd : tx.expiresDate!;
  if (environment === 'sandbox') {
    const allowed = await sandboxEnd(db, input, Number(row.id), priorStart);
    if (!allowed || allowed < priorEnd) return review;
    end = Math.min(end, allowed);
  }
  const now = (await new WorkLeaseDao(db).now()).getTime();
  if (snapshot.status === 5) {
    if (!same) return review;
    const financial = new ApplePeriodFinancialDao(db);
    const earlier = await financial.latest(input, transaction);
    if (earlier?.state === 'revoked') return { outcome: 'revoked' };
    if (earlier && (!earlier.signed_at_ms || Number(earlier.signed_at_ms) >= tx.revocationDate!)) return stale;
    await financial.apply(input, transaction, start, { state: 'revoked', eventId: null, signedAt: tx.signedDate! });
    return { outcome: 'revoked' };
  }
  if (await new ApplePeriodRevocationDao(db).revokedInSnapshot(input, transaction, start)) return stale;
  const expired = snapshot.status === 2;
  // A late expired period that has never been served belongs to the separate
  // missed-period flow. Do not replace its historical anchor or mark it delivered.
  if (!same && (expired || tx.transactionReason !== 'RENEWAL' || start < prior.expiresDate ||
      start > now || transaction === chainId || prior.isUpgraded || prior.revocationDate)) return review;
  if (same && !['active', 'trialing'].includes(row.status))
    return expired && ['expired', 'canceled'].includes(row.status) ? { outcome: 'expired' } : stale;
  const oldRenewal = stored.renewalInfo, next = snapshot.renewalInfo;
  if (oldRenewal?.signedDate && (next.signedDate! < oldRenewal.signedDate ||
      (next.signedDate === oldRenewal.signedDate &&
        (oldRenewal.autoRenewStatus !== next.autoRenewStatus || oldRenewal.autoRenewProductId !== next.autoRenewProductId))))
    return stale;

  if (expired ? end > now : end <= now) return stale;
  const cancel = !expired && renewal.cancelAtPeriodEnd;
  const outcome = expired ? 'expired' : cancel ? 'canceled' : 'active';
  if (same && !expired && oldRenewal && Boolean(row.cancel_at_period_end) === cancel &&
      oldRenewal.autoRenewStatus === next.autoRenewStatus && oldRenewal.autoRenewProductId === next.autoRenewProductId) {
    // Keep the newest signed watermark even if the flag is unchanged. A late
    // notification from between two observations cannot reverse the newer one.
    if (!oldRenewal.signedDate || oldRenewal.signedDate < next.signedDate!) {
      await db('billing_subscriptions').where({ id: row.id }).update({
        metadata_json: stringifyJson({ ...stored, renewalInfo: next })
      });
    }
    return { outcome };
  }

  const periodStart = new Date(start), periodEnd = new Date(end);
  const source = environment + ':' + transaction;
  const status = expired ? 'canceled' : 'active';
  const raw = input.currentGrant;
  const grant = raw && !same ? { ...raw, periodEnd, expiresAt: raw.usePeriodEndAsExpiry ? periodEnd : raw.expiresAt,
    metadata: { ...raw.metadata, periodEnd } } : null;
  const result = await fulfillAppleSubscription(db, input, billingAccountId, {
    transaction, product: tx.productId!, currentGrant: grant, suppressCurrentAllowance: same, authorization: null,
    lifecycle: {
      subscription: { provider: 'apple', providerEnvironment: environment, providerSubscriptionId: chainId,
        billingAccountId, productCode, planCode, status, currentPeriodStart: periodStart, currentPeriodEnd: periodEnd,
        cancelAtPeriodEnd: cancel, rawProviderStatus: status,
        metadata: { transaction: tx, signedTransactionInfo, renewalInfo: next, pendingPlanCode: renewal.pendingPlanCode,
          pendingProductId: renewal.pendingProductId, pendingEffectiveDate: renewal.pendingEffectiveDate } },
      sourceTransactionId: source,
      activationEvent: { productCode, billingAccountId, eventType: 'subscription.activated',
        idempotencyKey: 'subscription.activated:apple:' + source,
        source: { provider: 'apple', resourceType: 'transaction', resourceId: source },
        payload: { planCode, subscriptionId: chainId, activationTransactionId: transaction, status,
          currentPeriodStart: periodStart.toISOString(), currentPeriodEnd: periodEnd.toISOString(), cancelAtPeriodEnd: cancel } }
    }
  });
  if (result.stale || result.renewalIgnored) return stale;
  if (cancel) {
    const ref = environment + ':' + chainId;
    await persistRecoveryEvent(db, { productCode, billingAccountId, eventType: 'subscription.cancel_scheduled',
      idempotencyKey: 'subscription.cancel_scheduled:apple:' + ref + ':' + periodEnd.toISOString(),
      source: { provider: 'apple', resourceType: 'subscription', resourceId: ref },
      payload: { planCode, subscriptionId: chainId, currentPeriodEnd: periodEnd.toISOString() } });
  }
  if (expired || !same) {
    await persistRecoveryEvent(db, { productCode, billingAccountId, eventType: 'plan_access.changed',
      idempotencyKey: 'apple.period:' + source + ':' + status,
      source: { provider: 'apple', resourceType: 'transaction', resourceId: source },
      payload: { accountId: String(account.external_account_id), planCode, subscriptionId: chainId,
        accessSource: 'subscription', accessExpiresAt: periodEnd.toISOString(), outcome, status } });
  }
  return { outcome };
}
