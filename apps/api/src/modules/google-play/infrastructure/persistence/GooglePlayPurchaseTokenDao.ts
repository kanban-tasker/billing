import { randomUUID } from 'node:crypto';
import { GooglePlayTokenExecutionContext } from '../GooglePlayTokenExecutionContext.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { LeaseLostError } from '../../../jobs/domain/WorkLease.js';
import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { stringifyJson } from '../../../../db/knex.js';
import type { EncryptedGooglePlayToken } from '../../domain/GooglePlayTokenVault.js';
import type { GooglePlayProductType, GooglePlayPurchaseSnapshot } from '../../domain/GooglePlayPublisher.js';
import type {
  GooglePlayFinalizationStatus,
  GooglePlayTokenClaim
} from '../../domain/GooglePlayPurchaseTokenRepository.js';

const LINK_TABLE = 'billing_google_play_account_links';
const TOKEN_TABLE = 'billing_google_play_purchase_tokens';

@injectable()
export class GooglePlayPurchaseTokenDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  findAccountLink(billingAccountId: number, packageName: string): Promise<Record<string, unknown> | undefined> {
    return this.db(LINK_TABLE).where({ billing_account_id: billingAccountId, package_name: packageName }).first();
  }

  findAccountLinkByObfuscated(
    packageName: string,
    obfuscatedAccountId: string
  ): Promise<Record<string, unknown> | undefined> {
    return this.db(LINK_TABLE).where({ package_name: packageName, obfuscated_account_id: obfuscatedAccountId }).first();
  }

  async createAccountLink(input: {
    billingAccountId: number;
    productCode: string;
    packageName: string;
    obfuscatedAccountId: string;
  }): Promise<Record<string, unknown>> {
    await this.db(LINK_TABLE)
      .insert({
        billing_account_id: input.billingAccountId,
        product_code: input.productCode,
        package_name: input.packageName,
        obfuscated_account_id: input.obfuscatedAccountId
      })
      .onConflict(['billing_account_id', 'package_name'])
      .ignore();
    return this.findAccountLink(input.billingAccountId, input.packageName) as Promise<Record<string, unknown>>;
  }

  findToken(purchaseTokenHash: string): Promise<Record<string, unknown> | undefined> {
    return this.db(TOKEN_TABLE).where({ purchase_token_hash: purchaseTokenHash }).first();
  }

  async fillTokenIdentity(input: {
    purchaseTokenHash: string;
    productId: string | null;
    productType: GooglePlayProductType | null;
    replace: boolean;
  }): Promise<Record<string, unknown>> {
    const update: Record<string, unknown> = { updated_at: this.db.fn.now() };
    if (input.productId) {
      update.product_id = input.replace ? input.productId : this.db.raw('coalesce(product_id, ?)', [input.productId]);
    }
    if (input.productType) {
      update.product_type = input.replace
        ? input.productType
        : this.db.raw('coalesce(product_type, ?)', [input.productType]);
    }
    await this.mutation(input.purchaseTokenHash).update(update);
    return this.findToken(input.purchaseTokenHash) as Promise<Record<string, unknown>>;
  }

  async createToken(input: {
    purchaseTokenHash: string;
    encrypted: EncryptedGooglePlayToken;
    packageName: string;
    productId: string | null;
    productType: GooglePlayProductType | null;
  }): Promise<Record<string, unknown>> {
    await this.db(TOKEN_TABLE)
      .insert({
        purchase_token_hash: input.purchaseTokenHash,
        purchase_token_ciphertext: input.encrypted.ciphertext,
        purchase_token_iv: input.encrypted.iv,
        purchase_token_auth_tag: input.encrypted.authTag,
        encryption_key_version: input.encrypted.keyVersion,
        package_name: input.packageName,
        product_id: input.productId,
        product_type: input.productType
      })
      .onConflict('purchase_token_hash')
      .ignore();
    return this.findToken(input.purchaseTokenHash) as Promise<Record<string, unknown>>;
  }

  async updateVerification(input: {
    purchaseTokenHash: string;
    billingAccountId?: number | undefined;
    productCode?: string | undefined;
    snapshot: GooglePlayPurchaseSnapshot;
    linkedPurchaseTokenHash: string | null;
    latestOrderIdHash: string | null;
    finalizationStatus: GooglePlayFinalizationStatus;
  }): Promise<Record<string, unknown>> {
    const existing = await this.findToken(input.purchaseTokenHash);
    const update: Record<string, unknown> = {
      product_id: input.snapshot.productId,
      product_type: input.snapshot.productType,
      provider_environment: input.snapshot.providerEnvironment,
      base_plan_id: input.snapshot.basePlanId,
      linked_purchase_token_hash: input.linkedPurchaseTokenHash,
      latest_order_id_hash: input.latestOrderIdHash,
      purchase_state: input.snapshot.purchaseState,
      raw_provider_status: input.snapshot.rawProviderStatus,
      acknowledgement_state: input.snapshot.acknowledgementState,
      consumption_state: input.snapshot.consumptionState,
      finalization_status: this.db.raw(
        `case
          when finalization_status = 'completed' then finalization_status
          when fulfillment_status = 'completed' and ? = 'not_required' then finalization_status
          else ?
        end`,
        [input.finalizationStatus, input.finalizationStatus]
      ),
      finalization_error_code: null,
      next_reconciliation_at: this.db.raw(
        "case when reconciliation_status = 'eligible' then null else next_reconciliation_at end"
      ),
      purchase_time: input.snapshot.purchaseTime,
      expiry_time: input.snapshot.expiryTime,
      cancel_at_period_end: input.snapshot.cancelAtPeriodEnd,
      last_verified_at: this.db.fn.now(),
      metadata_json: stringifyJson({
        quantity: input.snapshot.quantity,
        providerEnvironment: input.snapshot.providerEnvironment
      }),
      updated_at: this.db.fn.now()
    };
    if (existing?.voided_at) {
      // An incomplete snapshot cannot identify a new paid period or lift a refund.
      if (
        existing.product_type !== 'one_time' &&
        input.snapshot.productType === 'subscription' &&
        input.latestOrderIdHash &&
        existing.latest_order_id_hash &&
        existing.latest_order_id_hash !== input.latestOrderIdHash
      ) {
        update.voided_at = null;
      } else {
        update.latest_order_id_hash = existing.latest_order_id_hash;
      }
    }
    if (input.billingAccountId !== undefined) update.billing_account_id = input.billingAccountId;
    if (input.productCode !== undefined) update.product_code = input.productCode;
    const query = this.mutation(input.purchaseTokenHash);
    const billingAccountId = input.billingAccountId;
    if (billingAccountId !== undefined) {
      query.where((account) => {
        account.whereNull('billing_account_id').orWhere('billing_account_id', billingAccountId);
      });
    }
    const productCode = input.productCode;
    if (productCode !== undefined) {
      query.where((product) => {
        product.whereNull('product_code').orWhere('product_code', productCode);
      });
    }
    if (!(await query.update(update)) && GooglePlayTokenExecutionContext.current()) throw new LeaseLostError();
    return this.findToken(input.purchaseTokenHash) as Promise<Record<string, unknown>>;
  }

  updateFinalization(input: {
    purchaseTokenHash: string;
    status: GooglePlayFinalizationStatus;
    acknowledgementState?: string | undefined;
    consumptionState?: string | undefined;
    errorCode?: string | null | undefined;
  }): Promise<number> {
    const update: Record<string, unknown> = {
      finalization_status: input.status,
      finalization_attempts: this.db.raw('finalization_attempts + 1'),
      finalization_error_code: input.errorCode ?? null,
      updated_at: this.db.fn.now()
    };
    if (input.acknowledgementState !== undefined) update.acknowledgement_state = input.acknowledgementState;
    if (input.consumptionState !== undefined) update.consumption_state = input.consumptionState;
    // A delayed provider failure must not undo a completed acknowledgement/consumption.
    return this.mutation(input.purchaseTokenHash).whereNot({ finalization_status: 'completed' }).update(update);
  }

  markFulfilled(purchaseTokenHash: string, finalizationStatus: GooglePlayFinalizationStatus): Promise<number> {
    return this.mutation(purchaseTokenHash)
      .whereNull('voided_at')
      .update({
        fulfillment_status: 'completed',
        fulfillment_error_code: null,
        finalization_status: this.db.raw(
          "case when finalization_status = 'completed' then finalization_status else ? end",
          [finalizationStatus]
        ),
        finalization_error_code: null,
        updated_at: this.db.fn.now()
      });
  }

  markFulfillmentFailed(purchaseTokenHash: string, errorCode: string): Promise<number> {
    return this.mutation(purchaseTokenHash).whereNot({ fulfillment_status: 'completed' }).update({
      fulfillment_status: 'failed',
      fulfillment_error_code: errorCode,
      finalization_status: 'not_required',
      updated_at: this.db.fn.now()
    });
  }

  clearReconciliationFailure(purchaseTokenHash: string, nextCheck?: Date | null): Promise<number> {
    return this.mutation(purchaseTokenHash).update({
      reconciliation_status: 'eligible',
      reconciliation_attempts: 0,
      next_reconciliation_at: nextCheck ?? null,
      reconciliation_error_code: null,
      quarantined_at: null,
      updated_at: this.db.fn.now()
    });
  }

  scheduleReconciliationRetry(purchaseTokenHash: string, nextAttemptAt: Date, errorCode: string): Promise<number> {
    return this.mutation(purchaseTokenHash)
      .whereNot({ reconciliation_status: 'quarantined' })
      .update({
        reconciliation_status: 'retry_wait',
        reconciliation_attempts: this.db.raw('reconciliation_attempts + 1'),
        next_reconciliation_at: nextAttemptAt,
        reconciliation_error_code: errorCode,
        updated_at: this.db.fn.now()
      });
  }

  quarantine(purchaseTokenHash: string, errorCode: string): Promise<number> {
    return this.mutation(purchaseTokenHash).update({
      reconciliation_status: 'quarantined',
      next_reconciliation_at: null,
      reconciliation_error_code: errorCode,
      quarantined_at: this.db.fn.now(),
      updated_at: this.db.fn.now()
    });
  }

  markVoided(purchaseTokenHash: string, orderIdHash: string, voidedAt: Date, reason: string): Promise<number> {
    return this.mutation(purchaseTokenHash).update({
      latest_order_id_hash: orderIdHash,
      purchase_state: 'revoked',
      raw_provider_status: `VOIDED:${reason}`,
      finalization_status: 'not_required',
      finalization_error_code: null,
      voided_at: voidedAt,
      updated_at: this.db.fn.now()
    });
  }

  async claimOperation(purchaseTokenHash: string, durationMs: number): Promise<GooglePlayTokenClaim | null> {
    const token = randomUUID();
    const now = await new WorkLeaseDao(this.db).now();
    const expiresAt = new Date(now.getTime() + durationMs);
    return (await this.tryAcquireOperationLock(purchaseTokenHash, token, expiresAt))
      ? { purchaseTokenHash, token, expiresAt }
      : null;
  }

  async renewOperation(claim: GooglePlayTokenClaim, durationMs: number): Promise<boolean> {
    const now = await new WorkLeaseDao(this.db).now();
    return (await this.owned(claim).update({ operation_locked_until: new Date(now.getTime() + durationMs) })) === 1;
  }

  tryAcquireOperationLock(purchaseTokenHash: string, lockId: string, lockedUntil: Date): Promise<number> {
    const clock = new WorkLeaseDao(this.db);
    return this.db(TOKEN_TABLE)
      .where({ purchase_token_hash: purchaseTokenHash })
      .andWhere((available) => {
        available
          .whereNull('operation_lock_id')
          .orWhere(clock.timestampExpression('operation_locked_until'), '<=', clock.nowExpression());
      })
      .update({ operation_lock_id: lockId, operation_locked_until: lockedUntil, updated_at: this.db.fn.now() });
  }

  private owned(claim: GooglePlayTokenClaim) {
    const clock = new WorkLeaseDao(this.db);
    return this.db(TOKEN_TABLE)
      .where({ purchase_token_hash: claim.purchaseTokenHash, operation_lock_id: claim.token })
      .where(clock.timestampExpression('operation_locked_until'), '>', clock.nowExpression());
  }

  private mutation(purchaseTokenHash: string) {
    const claim = GooglePlayTokenExecutionContext.current();
    if (claim) {
      if (claim.purchaseTokenHash !== purchaseTokenHash) throw new LeaseLostError();
      return this.owned(claim);
    }
    const clock = new WorkLeaseDao(this.db);
    return this.db(TOKEN_TABLE)
      .where({ purchase_token_hash: purchaseTokenHash })
      .andWhere((available) => {
        available
          .whereNull('operation_lock_id')
          .orWhere(clock.timestampExpression('operation_locked_until'), '<=', clock.nowExpression());
      });
  }

  releaseOperationLock(purchaseTokenHash: string, lockId: string): Promise<number> {
    return this.db(TOKEN_TABLE).where({ purchase_token_hash: purchaseTokenHash, operation_lock_id: lockId }).update({
      operation_lock_id: null,
      operation_locked_until: null,
      updated_at: this.db.fn.now()
    });
  }

  async markActivityReported(hash: string, state: string, revision: number): Promise<void> {
    const written = await this.mutation(hash).where('reported_revision', revision - 1)
      .update({ reported_state: state, reported_revision: revision });
    if (written !== 1) throw new LeaseLostError();
  }

  async lastVoidSweep(packageName: string): Promise<number | null> {
    const row = await this.db('billing_google_play_void_sweeps').where({ package_name: packageName }).first();
    return row ? Number(row.covered_through_ms) : null;
  }

  async advanceVoidSweep(packageName: string, throughMs: number): Promise<void> {
    const table = 'billing_google_play_void_sweeps';
    await this.db(table).insert({ package_name: packageName, covered_through_ms: throughMs })
      .onConflict('package_name').merge(['covered_through_ms'])
      .where(table + '.covered_through_ms', '<', throughMs);
  }

  listPendingFinalization(limit: number): Promise<Record<string, unknown>[]> {
    return this.db(TOKEN_TABLE)
      .whereIn('finalization_status', ['pending', 'failed'])
      .where({ fulfillment_status: 'completed' })
      .whereNull('voided_at')
      .orderBy('updated_at', 'asc')
      .limit(limit);
  }

  listForReconciliation(limit: number, expiredSubscriptionCutoff: Date): Promise<Record<string, unknown>[]> {
    return this.db(TOKEN_TABLE)
      .where((due) => {
        due.where((routine) => {
          routine.where({ reconciliation_status: 'eligible' }).where((time) => {
            time.whereNull('next_reconciliation_at').orWhere('next_reconciliation_at', '<=', new Date());
          });
        }).orWhere((retry) => {
          retry.where({ reconciliation_status: 'retry_wait' }).where('next_reconciliation_at', '<=', new Date());
        });
      })
      .where((eligible) => {
        eligible.whereNull('voided_at').orWhere('product_type', 'subscription').orWhereNull('product_type');
      })
      .whereNotIn('id', this.settledCreditPackIds())
      .whereNotIn('id', this.unqueryableSubscriptionIds(expiredSubscriptionCutoff))
      .orderByRaw('case when last_verified_at is null then 0 else 1 end')
      .orderBy('last_verified_at', 'asc')
      .limit(limit);
  }

  private settledCreditPackIds() {
    // Consumption alone is not evidence that Billing delivered the credits to this account.
    return this.db(TOKEN_TABLE + ' as token').select('token.id')
      .join('billing_purchases as purchase', function () {
        this.on('purchase.provider_checkout_session_id', 'token.purchase_token_hash')
          .andOn('purchase.billing_account_id', 'token.billing_account_id')
          .andOn('purchase.product_code', 'token.product_code')
          .andOn('purchase.provider_environment', 'token.provider_environment');
      })
      .join('billing_credit_grants as credit', function () {
        this.on('credit.billing_account_id', 'token.billing_account_id')
          .andOn('credit.product_code', 'token.product_code');
      })
      .where({
        'token.product_type': 'one_time', 'token.purchase_state': 'active',
        'token.fulfillment_status': 'completed', 'token.consumption_state': 'completed',
        'token.finalization_status': 'completed', 'token.reconciliation_status': 'eligible',
        'purchase.provider': 'google_play', 'purchase.status': 'completed',
        'credit.grant_type': 'purchased_topup', 'credit.source_type': 'purchase',
        'credit.source_provider': 'google_play'
      })
      .whereNotNull('token.last_verified_at')
      .whereNotNull('token.reported_state')
      .where('credit.original_amount', '>', 0)
      .whereRaw("credit.source_id = 'google_play:' || token.provider_environment || ':' || token.purchase_token_hash");
  }

  private unqueryableSubscriptionIds(cutoff: Date) {
    const clock = new WorkLeaseDao(this.db);
    // Positive subquery keeps unknown/null states eligible and filters before LIMIT.
    // This is selection only: retain financial records and independent RTDN/void handling.
    return this.db(TOKEN_TABLE)
      .select('id')
      .where({ product_type: 'subscription', fulfillment_status: 'completed' })
      .whereIn('finalization_status', ['completed', 'not_required'])
      .where(clock.timestampExpression('expiry_time'), '<', cutoff)
      .where(clock.timestampExpression('last_verified_at'), '>=', clock.timestampExpression('expiry_time'))
      .where((terminal) => {
        terminal.where((expired) => {
          expired.where({ purchase_state: 'expired', raw_provider_status: 'SUBSCRIPTION_STATE_EXPIRED' })
            .whereExists(this.appliedSubscriptionExpiration('<='));
        }).orWhere((voided) => {
          // A void can affect an earlier order on a still-active subscription.
          // Require a verified expiration after the void and the same end in the ledger.
          voided.where({ purchase_state: 'revoked', raw_provider_status: 'SUBSCRIPTION_STATE_EXPIRED:VOIDED_ORDER' })
            .where((work) => {
              work.where('reconciliation_status', 'eligible').orWhere('reconciliation_error_code', 'purchase_not_found');
            })
            .where(clock.timestampExpression('last_verified_at'), '>=', clock.timestampExpression('voided_at'))
            .whereExists(this.appliedVoidedSubscriptionExpiration());
        });
      });
  }

  private appliedVoidedSubscriptionExpiration() {
    // Play renewals share a subscription token. Fulfillment stores the verified
    // order hash as the ledger's currentPeriodKey for the applied period.
    const metadata = 'applied.metadata_json';
    const order = `${TOKEN_TABLE}.latest_order_id_hash`;
    const expiration = this.appliedSubscriptionExpiration('=');
    return this.db.client.config.client === 'pg'
      ? expiration.whereRaw("(cast(?? as jsonb) ->> 'currentPeriodKey') = ??", [metadata, order])
      : expiration.whereRaw("case when json_valid(??) then (?? ->> 'currentPeriodKey') end = ??", [metadata, metadata, order]);
  }

  private appliedSubscriptionExpiration(periodEndComparison: '<=' | '=') {
    const clock = new WorkLeaseDao(this.db);
    // Verification is persisted before fulfillment. A historical completed flag
    // alone cannot prove the latest expiration reached the subscription ledger.
    return this.db('billing_subscriptions as applied').select(this.db.raw('1'))
      .where({ 'applied.provider': 'google_play', 'applied.status': 'canceled' })
      .whereRaw('?? = ??', ['applied.raw_provider_status', `${TOKEN_TABLE}.raw_provider_status`])
      .whereRaw('?? = ??', ['applied.provider_subscription_id', `${TOKEN_TABLE}.purchase_token_hash`])
      .whereRaw('?? = ??', ['applied.billing_account_id', `${TOKEN_TABLE}.billing_account_id`])
      .whereRaw('?? = ??', ['applied.product_code', `${TOKEN_TABLE}.product_code`])
      .whereRaw('?? = ??', ['applied.provider_environment', `${TOKEN_TABLE}.provider_environment`])
      .where(clock.timestampExpression('applied.updated_at'), '>=', clock.timestampExpression(`${TOKEN_TABLE}.last_verified_at`))
      .where(
        clock.timestampExpression('applied.current_period_end'),
        periodEndComparison,
        clock.timestampExpression(`${TOKEN_TABLE}.expiry_time`)
      );
  }
}
