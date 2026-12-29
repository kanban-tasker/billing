import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import type { RecoveryPeriod } from '../../domain/AppleRecoveryHistory.js';
import type { Claim } from '../../domain/AppleRecoveryRepository.js';

import { missedTestReasonPrefix } from '../../../review-access/domain/ReviewAccessOptions.js';
export { missedTestReasonPrefix };

// This is an additional operator permission, never evidence of a purchase.
// The caller verifies the signed, expired renewal in enforced Sandbox mode,
// then consumes here under the chain and owner locks in the settlement transaction.
export async function periodTestPermission(
  db: Knex.Transaction, claim: Claim, period: RecoveryPeriod, consume: boolean
): Promise<{expiresAt: Date; consumptionId: number | null} | undefined> {
  if (!db.isTransaction || claim.environment !== 'sandbox' || claim.source !== claim.destination ||
      !claim.productCode || !claim.chainId || !period.product || !period.transaction ||
      !Number.isSafeInteger(period.start) || !Number.isSafeInteger(period.end) ||
      period.start <= 0 || period.end <= period.start || period.transaction === claim.chainId) return;

  const owner = { billing_account_id: claim.destination, product_code: claim.productCode };
  const provider = { provider: 'apple', provider_environment: 'sandbox' };
  const purchase = { ...provider, provider_product_id: period.product, purchase_kind: 'subscription' };
  const subscription = await db('billing_subscriptions').where({
    ...owner, ...provider, provider_subscription_id: claim.chainId
  }).whereExists(db('billing_accounts').where({ id: claim.destination, product_code: claim.productCode })
    .whereNull('deleted_at').whereNull('deletion_requested_at').whereNull('deletion_operation_id')).first('id');
  if (!subscription) return;

  const clock = new WorkLeaseDao(db);
  const candidates = db('billing_test_purchase_authorizations').where({
    ...owner, ...purchase, reason_code: missedTestReasonPrefix + period.start,
    max_distinct_transactions: 1, status: 'active'
  }).whereNull('revoked_at')
    .where(clock.timestampExpression('valid_from'), '>=', clock.timestampExpression('created_at'))
    .where(clock.timestampExpression('valid_from'), '<=', clock.nowExpression())
    .where(clock.timestampExpression('expires_at'), '>', clock.nowExpression())
    .select('id', {
      issued: clock.timestampExpression('created_at'), valid: clock.timestampExpression('valid_from'),
      expiry: clock.timestampExpression('expires_at')
    }).orderBy('id').limit(2);
  if (consume && db.client.config.client === 'pg') candidates.forUpdate();
  const rows = await candidates;
  if (rows.length !== 1) return;
  const permission = rows[0]!;
  // Separate from both the original chain key and its :purchase: replacements.
  const transactionKey = 'apple:missed:v1:' + createHash('sha256').update(JSON.stringify([
    claim.productCode, claim.environment, claim.chainId, period.transaction
  ])).digest('hex');
  const used = await db('billing_test_purchase_consumptions').where({ authorization_id: permission.id })
    .orWhere({ ...provider, provider_transaction_key: transactionKey }).first('id');
  if (used) return;
  // Read the DB clock after waiting for any concurrent consumer/revocation.
  const now = (await clock.now()).getTime();
  const issued = Number(permission.issued), valid = Number(permission.valid), expiry = Number(permission.expiry);
  if (!(period.end < issued && issued <= valid && valid <= now && expiry > now + (period.end - period.start))) return;
  const expiresAt = new Date(expiry);
  if (!consume) return { expiresAt, consumptionId: null };
  const [inserted] = await db('billing_test_purchase_consumptions').insert({
    ...purchase, authorization_id: permission.id, billing_account_id: claim.destination,
    provider_transaction_key: transactionKey, subscription_id: subscription.id
  }).onConflict(['provider', 'provider_environment', 'provider_transaction_key']).ignore().returning('id');
  if (inserted) return { expiresAt, consumptionId: Number(inserted.id) };
}
