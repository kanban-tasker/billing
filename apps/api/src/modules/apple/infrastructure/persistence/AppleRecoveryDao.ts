import { applePhase } from '../../../../telemetry/AppleVerificationTiming.js';
import { ApplePeriodFinancialDao } from './ApplePeriodFinancialDao.js';
import { ApplePeriodCreditDao } from './ApplePeriodCreditDao.js';
import { AppleHistoricalDeliveryDao } from './AppleHistoricalDeliveryDao.js';
import { ApplePeriodRevocationDao } from './ApplePeriodRevocationDao.js';
import { grantCreditsWithHistory } from '../../../usage/infrastructure/persistence/TransactionalCreditGrant.js';
import { fulfillAppleSubscription } from './AppleSubscriptionFulfillment.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { lockAppleRecoveryChain } from './AppleRecoveryLock.js';
import { AppleMissedPeriodDao } from './AppleMissedPeriodDao.js';
import { declinedSandboxSequence } from './AppleSandboxDecline.js';
import { reconcileAppleObservation } from './AppleSubscriptionReconciliation.js';
import type { AppleSubscriptionObservation } from '../../domain/AppleSubscriptionObservation.js';
import { inject, injectable } from 'inversify';
import type { Knex } from 'knex';
import { TYPES } from '../../../../di/types.js';
import type { RecoveryPeriod } from '../../domain/AppleRecoveryHistory.js';
import { HttpError, conflict } from '../../../../http/errors.js';
import { periodTestPermission } from './ApplePeriodTestPermission.js';
import { samePeriod } from './AppleRenewalGap.js';
import type { AppleRecoveryRepository, Chain, Claim, RenewalGap, RecoveryAllowance, RecoveryActivation, ApplePeriodFinancialEvent } from '../../domain/AppleRecoveryRepository.js';

const claims = 'billing_apple_recoveries';
const receipts = 'billing_apple_deliveries';
const key = (chain: Chain) => ({ product_code: chain.productCode, environment: chain.environment, chain_id: chain.chainId });
const receipt = (chain: Chain, account: number, tx: string, product: string) => ({
  product_code: chain.productCode, environment: chain.environment, transaction_id: tx, account_id: account, store_product_id: product
});

@injectable()
export class AppleRecoveryDao implements AppleRecoveryRepository {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  async reconcileSubscription(input: AppleSubscriptionObservation) {
    return this.db.transaction(async db => {
      await lockAppleRecoveryChain(db, input);
      const result = await reconcileAppleObservation(db, input);
      await new WorkLeaseDao(db).assertExecutionAuthority();
      return result;
    });
  }

  async applyFinancialEvent(chain: Chain, transaction: string, start: number, event: ApplePeriodFinancialEvent) {
    await this.db.transaction(async db=>{
      await lockAppleRecoveryChain(db,chain);
      await new ApplePeriodFinancialDao(db).apply(chain,transaction,start,event);
      // Also fence unlinked/same-state events, which may not touch an account DAO.
      await new WorkLeaseDao(db).assertExecutionAuthority();
    });
  }
  async fulfillSubscription(chain: Chain, account: number, input: RecoveryActivation) {
    return this.db.transaction(async db => {
      applePhase('appleChainLockMs');
      await lockAppleRecoveryChain(db,chain);
      applePhase('appleLifecycleMs');
      const result=await fulfillAppleSubscription(db,chain,account,input);
      await new WorkLeaseDao(db).assertExecutionAuthority();
      applePhase('appleCommitMs');
      return result;
    });
  }
  async delivered(chain: Chain, account: number, tx: string, product: string) {
    return Boolean(await this.db(receipts).where(receipt(chain, account, tx, product)).first('transaction_id'));
  }
  async historicallyDelivered(chain: Chain, account: number, tx: string, periodStart: number, plan: string) {
    return new AppleHistoricalDeliveryDao(this.db).historicallyDelivered(chain,account,tx,periodStart,plan);
  }
  async deletedOwnerDelivered(chain: Chain, destination: number, period: RecoveryPeriod, plan: string) {
    return new AppleHistoricalDeliveryDao(this.db).deletedOwnerDelivered(chain,destination,period,plan);
  }
  async recordDelivery(chain: Chain, account: number, tx: string, product: string) {
    await this.db(receipts).insert(receipt(chain, account, tx, product)).onConflict().ignore();
  }
  async cutover(chain: Chain, destination: number) {
    const row = await this.db(claims).where({ ...key(chain), destination_account: destination, status: 'linked' }).orderBy('id', 'desc').first();
    return row && { time: Number(row.cutover_ms), suppressCredit: row.authority === 'review', transaction: String(row.cutover_transaction) };
  }
  async approve(claim: Claim, reviewer: string) {
    await this.db.transaction(async db => {
      await this.checkParties(db, claim);
      const identity = { ...key(claim), source_account: claim.source };
      await db(claims).insert({ ...identity, destination_account: claim.destination, status: 'approved', authority: 'review', reviewer })
        .onConflict(['product_code', 'environment', 'chain_id', 'source_account']).ignore();
      const row = await db(claims).where(identity).first();
      if (row.status === 'approved' && row.authority === 'review' && Date.now() - new Date(row.updated_at).getTime() > 86400000) {
        await db(claims).where({ id: row.id }).update({ reviewer, destination_account: claim.destination, updated_at: db.fn.now() });
        return;
      }
      if (Number(row.destination_account) !== claim.destination) conflict('Another recovery is reserved.', 'apple_recovery_conflict');
    });
  }
  async reserve(claim: Claim, boundNewPurchase: boolean, tx: string, time: number) {
    await this.db.transaction(async db => {
      const source = await this.checkParties(db, claim);
      const identity = { ...key(claim), source_account: claim.source };
      if (boundNewPurchase && time > new Date(source.deleted_at).getTime()) {
        await db(claims).insert({ ...identity, destination_account: claim.destination, authority: 'new_purchase', status: 'approved' })
          .onConflict(['product_code', 'environment', 'chain_id', 'source_account']).ignore();
      }
      const row = await db(claims).where(identity).first();
      if (!row || Number(row.destination_account) !== claim.destination) conflict('Recovery requires review.', 'apple_recovery_review_required');
      if (row.status === 'started' && (row.cutover_transaction === tx || time > Number(row.cutover_ms))) return;
      if (row.status === 'approved' && row.authority === 'review' && Date.now() - new Date(row.updated_at).getTime() > 86400000)
        conflict('Recovery approval has expired.', 'apple_recovery_review_required');
      if (row.status !== 'approved') conflict('Recovery needs reconciliation.', 'apple_recovery_conflict');
      await db(claims).where({ id: row.id }).update({ status: 'started', cutover_transaction: tx, cutover_ms: time, updated_at: db.fn.now() });
    });
  }
  async statusFor(chain: Chain, destination: number) {
    const row = await this.db(claims).where({ ...key(chain), destination_account: destination }).whereIn('status', ['approved', 'started']).orderBy('id', 'desc').first();
    if (row?.status === 'started') return row.authority === 'review' ? 'started_review' as const : 'started_purchase' as const;
    if (row?.status === 'approved' && Date.now() - new Date(row.updated_at).getTime() <= 86400000) return 'approved' as const;
    return undefined;
  }
  async beginTokenUpdate(claim: Claim) {
    return (await this.db(claims).where({ ...key(claim), source_account: claim.source, destination_account: claim.destination,
      status: 'started', token_update_sent: false }).update({ token_update_sent: true, updated_at: this.db.fn.now() })) === 1;
  }
  async trackOperation(operationId: string, externalAccount: string, chain: Chain, account: number, tx: string, product: string, settlement = false) {
    await this.db('billing_apple_recovery_operations').insert({ operation_id: operationId, external_account: externalAccount, ...(settlement ? {settlement_state:"ready"} : {}),
      ...receipt(chain, account, tx, product) });
  }
  async eligibleDestination(claim: Claim, periods: RecoveryPeriod[]) {
    try {
      return await this.db.transaction(async db => {
        await this.checkParties(db, claim, false);
        const existing = await db(claims).where({ ...key(claim), source_account: claim.source }).first();
        return (!existing || Number(existing.destination_account) === claim.destination) &&
          await this.periodsAvailable(db, claim, periods);
      });
    } catch (error) {
      if (error instanceof HttpError && error.code === 'apple_recovery_conflict') return false;
      throw error;
    }
  }

  private async periodsAvailable(db: Knex.Transaction, claim: Claim, periods: RecoveryPeriod[]) {
    if (!periods.length) return true;
    if ((await new ApplePeriodRevocationDao(db).revokedTransactions(claim,periods)).size) return false;
    const foreignReceipt = await db(receipts).where({ product_code: claim.productCode, environment: claim.environment })
      .whereIn('transaction_id', periods.map(p => p.transaction)).whereNot('account_id', claim.destination).first('account_id');
    if (foreignReceipt) return false;
    return new ApplePeriodCreditDao(db).available(claim,claim.destination,periods.map(p=>p.start));
  }

  async missedPeriodsEligible(claim: Claim, periods: RecoveryPeriod[], plan: string) {
    return this.db.transaction(async db => {
      const missed = new AppleMissedPeriodDao(db);
      return await this.periodsAvailable(db, claim, periods) && await missed.eligible(claim, periods, plan, false);
    });
  }

  async sandboxTestDeclined(claim: Claim, periods: RecoveryPeriod[], plan: string, bundle: string, token: string) {
    const snapshot = this.db.client.config.client === 'pg' ? { isolationLevel: 'repeatable read' as const, readOnly: true } : undefined;
    return this.db.transaction(db => declinedSandboxSequence(db, claim, periods, plan, bundle, token), snapshot);
  }

  async renewalGapAvailable(claim: Claim, gap: RenewalGap, plan: string) {
    return this.db.transaction(async db => {
      if (!await this.periodsAvailable(db, claim, gap.history) ||
          !await new AppleMissedPeriodDao(db).eligible(claim, gap.history, plan, false, gap)) return false;
      return claim.environment === 'production' || Boolean(await periodTestPermission(db, claim, gap.target, false));
    });
  }

  async settleMissedPeriods(claim: Claim, periods: RecoveryAllowance[], plan: string, token: string,
    authorizationEnd: Date | null, consumptionId: number | null, operationId?: string, gap?: RenewalGap) {
    await this.db.transaction(async db => {
      await lockAppleRecoveryChain(db,claim);
      const missed = new AppleMissedPeriodDao(db);
      if (operationId) {
        const owned = await db('billing_apple_recovery_operations').where({operation_id:operationId,
          product_code:claim.productCode,account_id:claim.destination,settlement_state:'ready'}).update({settlement_state:'settled'});
        if (owned !== 1) conflict('Settlement was fenced during reconciliation.', 'apple_recovery_unavailable');
      }
      const history = gap?.history ?? periods;
      if (gap && (periods.length !== 1 || !samePeriod(periods[0]!, gap.target)))
        conflict('An exact renewal is required.', 'apple_recovery_review_required');
      // A competing confirmation can commit while the provider status is being read.
      // Never consume another permission or recreate a benefit on that retry.
      if (gap && await db(receipts).where(receipt(claim, claim.destination, gap.target.transaction, gap.target.product)).first()) {
        if (await new ApplePeriodRevocationDao(db).revoked(claim, gap.target.transaction, gap.target.start))
          conflict('The Apple period is revoked.', 'apple_recovery_review_required');
        return;
      }
      if (!await missed.eligible(claim, history, plan, true, gap) || !await this.periodsAvailable(db, claim, history))
        conflict('Missed purchase evidence changed.', 'apple_recovery_review_required');
      if (gap && claim.environment === 'sandbox') {
        const permit = await periodTestPermission(db, claim, gap.target, true);
        if (!permit?.consumptionId) conflict('A separate test authorization is required.', 'apple_recovery_unavailable');
        authorizationEnd = permit.expiresAt;
        consumptionId = permit.consumptionId;
      }
      await missed.settle(claim, periods, plan, token, authorizationEnd, consumptionId);
      await new WorkLeaseDao(db).assertExecutionAuthority();
    });
  }

  async missedPeriodRevoked(chain: Chain, transaction: string, periodStart?: number) {
    return new ApplePeriodRevocationDao(this.db).revoked(chain,transaction,periodStart);
  }

  async revokeMissedPeriod(chain: Chain, transaction: string, start: number, trackUnseen: boolean) {
    await this.db.transaction(async db => {
      await lockAppleRecoveryChain(db,chain);
      await new AppleMissedPeriodDao(db).revoke(chain, transaction, start, trackUnseen);
    });
  }

  async link(claim: Claim, periods: RecoveryAllowance[] = [], activation?: RecoveryActivation) {
    await this.db.transaction(async db => {
      await lockAppleRecoveryChain(db,claim);
      await this.checkParties(db, claim);
      await new ApplePeriodRevocationDao(db).preserveCurrentRefund(claim);
      if (activation) {
        const end = activation.lifecycle.subscription.currentPeriodEnd;
        const now = await new WorkLeaseDao(db).now();
        if (!end || !Number.isFinite(end.getTime()) || end <= now)
          conflict('The active period expired before linking.', 'apple_recovery_unavailable');
        const revoked = await new ApplePeriodRevocationDao(db).revoked(claim,activation.transaction,
          activation.lifecycle.subscription.currentPeriodStart?.getTime());
        if (revoked) conflict('The current period was revoked before linking.', 'apple_recovery_review_required');
      }
      const identity = { ...key(claim), source_account: claim.source, destination_account: claim.destination, status: 'started' };
      if (!await this.periodsAvailable(db, claim, periods))
        conflict('A recovery period has conflicting delivery evidence.', 'apple_recovery_review_required');
      const reserved = await db(claims).where(identity).first();
      if (await db(claims).where(identity).update({ status: 'linked', updated_at: db.fn.now() }) !== 1)
        conflict('Recovery reservation changed.', 'apple_recovery_conflict');
      const transfer = db('billing_subscriptions').where({
        provider: 'apple', provider_environment: claim.environment, product_code: claim.productCode,
        provider_subscription_id: claim.chainId, billing_account_id: claim.source
      });
      if (activation) transfer.andWhere(q => {
        q.whereNull('current_period_start').orWhere('current_period_start','<=',activation.lifecycle.subscription.currentPeriodStart ?? new Date(0));
      });
      if (await transfer.update({ billing_account_id: claim.destination, current_period_start: null, current_period_end: null,
        status: 'canceled', updated_at: db.fn.now() }) !== 1) conflict('Subscription ownership changed.', 'apple_recovery_conflict');
      const existingCredits=await new ApplePeriodCreditDao(db).findMany(claim,periods.map(p=>p.start),claim.destination);
      for (const period of periods) {
        const source=existingCredits.get(period.start)?.source_id;
        // Current allowance and its history follow verified lifecycle activation below.
        if (period.grant && period.transaction!==activation?.transaction)
          await grantCreditsWithHistory(db,source ? {...period.grant,sourceId:String(source)} : period.grant);
        // Current-period delivery is committed with activation below.
        if (period.transaction !== periods.at(-1)?.transaction)
          await db(receipts).insert(receipt(claim, claim.destination, period.transaction, period.product)).onConflict().ignore();
      }
      if (activation) {
        const suppressCurrent = reserved.authority === 'review' &&
          Number(reserved.cutover_ms) === activation.lifecycle.subscription.currentPeriodStart?.getTime();
        const currentGrant=activation.currentGrant ?? periods.find(p=>p.transaction===activation.transaction)?.grant ?? null;
        await fulfillAppleSubscription(db,claim,claim.destination,
          {...activation,currentGrant:suppressCurrent ? null : currentGrant,suppressCurrentAllowance:suppressCurrent},true);
      }
      await new WorkLeaseDao(db).assertExecutionAuthority();

    });
  }
  private async checkParties(db: Knex.Transaction, claim: Claim, lock = true) {
    const query = db('billing_accounts').where({ product_code: claim.productCode }).whereIn('id', [claim.source, claim.destination]).orderBy('id');
    if (lock && db.client.config.client === 'pg') query.forUpdate();
    const accounts = await query;
    const source = accounts.find(row => Number(row.id) === claim.source);
    const destination = accounts.find(row => Number(row.id) === claim.destination);
    if (!source?.deleted_at || source.deletion_requested_at || source.deletion_operation_id || !destination || destination.deleted_at || destination.deletion_requested_at || destination.deletion_operation_id)
      conflict('Recovery is unavailable for these accounts.', 'apple_recovery_conflict');
    const chain = await db('billing_subscriptions').where({ product_code: claim.productCode, provider: 'apple',
      provider_environment: claim.environment, provider_subscription_id: claim.chainId, billing_account_id: claim.source }).first();
    if (!chain) conflict('Subscription ownership changed.', 'apple_recovery_conflict');
    const other = await db('billing_subscriptions').where({ billing_account_id: claim.destination }).whereIn('status', ['active', 'trialing'])
      .where(q => { q.whereNull('current_period_end').orWhere('current_period_end', '>', new Date()); }).first();
    if (other) conflict('Destination already has a subscription.', 'apple_recovery_conflict');
    return source;
  }
}
