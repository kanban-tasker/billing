import type { WorkLease } from '../../../jobs/domain/WorkLease.js';
import { periodOpen } from '../../../subscriptions/infrastructure/persistence/SubscriptionPeriod.js';
import { safeErrorMetadata } from '../../../../telemetry/SafeTelemetry.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import type { ReserveUsageInput, CommitUsageInput, ReleaseUsageInput } from '../../domain/UsageLifecycle.js';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { configService } from '../../../../config.js';
import { insertAndReturnId, parseJson, stringifyJson } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import { conflict, notFound } from '../../../../http/errors.js';
import type { CreateUsageMeterRequest } from '@billing/types';
import type { UsageGrantInput } from '../../application/UsageDtos.js';
import { belongsToSubscription } from '../../domain/SubscriptionCreditSourceIdentity.js';
import { isIncludedCreditRolloverEnabled } from '../../domain/IncludedCreditRolloverPolicy.js';
import { toCreditGrant, toDaily, toUsageEvent, toUsageMeter, toUsageOutbox } from './UsageMappers.js';

type UsageBalance = {
  granted: number;
  used: number;
  reserved: number;
  remaining: number;
  periodStart: Date | null;
  periodEnd: Date | null;
};

@injectable()
export class UsageDao {
  private accountLocked = false;

  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  private inTransaction<T>(work: (transaction: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.db.isTransaction ? work(this.db as Knex.Transaction) : this.db.transaction(work);
  }

  private withAccount<T>(
    productCode: string,
    billingAccountId: number,
    work: (dao: UsageDao, lockedAccount: Record<string, unknown>) => Promise<T>
  ): Promise<T> {
    return this.inTransaction(async (transaction) => {
      const query = transaction('billing_accounts').where({ id: billingAccountId, product_code: productCode });
      if (!String(transaction.client.config.client).includes('sqlite')) query.forUpdate();
      const account = await query.first();
      if (!account) notFound('Billing account was not found for this product.');
      await new WorkLeaseDao(transaction).assertExecutionAuthority();
      const scoped = new UsageDao(transaction);
      scoped.accountLocked = true;
      return work(scoped, account);
    });
  }

  private async requireActiveAccount(billingAccountId: number): Promise<void> {
    const account = await this.db('billing_accounts').where({ id: billingAccountId }).first();
    if (!account || account.deleted_at) conflict('Deleted Billing accounts cannot spend or reserve credits.');
  }

  async listMeters(): Promise<Record<string, unknown>[]> {
    return this.db('billing_usage_meters').orderBy('meter_code');
  }

  async upsertMeter(input: CreateUsageMeterRequest): Promise<Record<string, unknown>> {
    const existing = await this.db('billing_usage_meters').where({ meter_code: input.meterCode }).first();
    const row = {
      meter_code: input.meterCode,
      display_name: input.displayName,
      unit_name: input.unitName ?? 'credits',
      enabled: input.enabled ?? true
    };
    if (existing) {
      await this.db('billing_usage_meters')
        .where({ id: existing.id })
        .update({ ...row, updated_at: this.db.fn.now() });
      return this.db('billing_usage_meters').where({ id: existing.id }).first() as Promise<Record<string, unknown>>;
    }
    const id = await insertAndReturnId(this.db, 'billing_usage_meters', row);
    return this.db('billing_usage_meters').where({ id }).first() as Promise<Record<string, unknown>>;
  }

  async available(productCode: string, billingAccountId: number, meterCode: string): Promise<number> {
    if (!this.accountLocked)
      return this.withAccount(productCode, billingAccountId, (dao) =>
        dao.available(productCode, billingAccountId, meterCode)
      );
    await this.expireStaleForAccountMeter(productCode, billingAccountId, meterCode, new Date());
    const grants = await this.db('billing_credit_grants').where({
      product_code: productCode,
      billing_account_id: billingAccountId,
      meter_code: meterCode,
      status: 'active'
    });
    const spendableGrants = await this.spendableGrants(this.db, productCode, billingAccountId, grants);
    const reserved = await this.db('billing_usage_reservations')
      .where({
        product_code: productCode,
        billing_account_id: billingAccountId,
        meter_code: meterCode,
        status: 'reserved'
      })
      .sum<{ total?: number | string | null }[]>({ total: 'reserved_quantity' });
    return Math.max(
      0,
      spendableGrants.reduce((sum, row) => sum + Number(row.remaining_amount ?? 0), 0) - Number(reserved[0]?.total ?? 0)
    );
  }

  async creditBalances(
    productCode: string,
    billingAccountId: number,
    meterCode: string
  ): Promise<{
    purchasedTopUpRemaining: number;
    totalRemaining: number;
  }> {
    if (!this.accountLocked)
      return this.withAccount(productCode, billingAccountId, (dao) =>
        dao.creditBalances(productCode, billingAccountId, meterCode)
      );
    await this.expireStaleForAccountMeter(productCode, billingAccountId, meterCode, new Date());
    const [grants, reserved] = await Promise.all([
      this.db('billing_credit_grants').where({
        product_code: productCode,
        billing_account_id: billingAccountId,
        meter_code: meterCode,
        status: 'active'
      }),
      this.db('billing_usage_reservations')
        .where({
          product_code: productCode,
          billing_account_id: billingAccountId,
          meter_code: meterCode,
          status: 'reserved'
        })
        .sum<{ total?: number | string | null }[]>({ total: 'reserved_quantity' })
    ]);
    const reservedAmount = Number(reserved[0]?.total ?? 0);
    const spendableGrants = await this.spendableGrants(this.db, productCode, billingAccountId, grants);
    const totalGrantedRemaining = spendableGrants.reduce((sum, row) => sum + Number(row.remaining_amount ?? 0), 0);
    const purchasedTopUpRemaining = spendableGrants
      .filter((row) => String(row.grant_type) === 'purchased_topup')
      .reduce((sum, row) => sum + Number(row.remaining_amount ?? 0), 0);

    return {
      purchasedTopUpRemaining,
      totalRemaining: Math.max(0, totalGrantedRemaining - reservedAmount)
    };
  }

  async grantCredits(input: UsageGrantInput): Promise<Record<string, unknown>> {
    if (!this.accountLocked)
      return this.withAccount(input.productCode, input.billingAccountId, (dao) => dao.grantCredits(input));
    const account = await this.db('billing_accounts').where({ id: input.billingAccountId }).first();
    if (!account || account.deleted_at) {
      conflict('Deleted Billing accounts cannot receive credit grants.');
    }
    if (input.sourceType === 'plan_access_grant') {
      const grant = await this.db('billing_plan_access_grants')
        .where({
          id: Number(input.sourceId),
          billing_account_id: input.billingAccountId,
          product_code: input.productCode,
          status: 'active'
        })
        .where('expires_at', '>', new WorkLeaseDao(this.db).nowExpression())
        .first();
      if (!grant) conflict('Plan access is no longer active; credits cannot be granted.');
    }
    const row = {
      grant_id: `grant_${randomUUID()}`,
      product_code: input.productCode,
      billing_account_id: input.billingAccountId,
      meter_code: input.meterCode,
      grant_type: input.grantType,
      source_provider: input.sourceProvider ?? null,
      source_type: input.sourceType ?? null,
      source_id: input.sourceId ?? null,
      original_amount: input.amount,
      remaining_amount: input.amount,
      period_start: input.periodStart ?? null,
      period_end: input.periodEnd ?? null,
      expires_at: input.expiresAt ?? (input.usePeriodEndAsExpiry === false ? null : (input.periodEnd ?? null)),
      status: 'active',
      metadata_json: stringifyJson(input.metadata ?? {})
    };
    const canonical =
      input.sourceType && input.sourceId
        ? await this.db('billing_credit_grants')
            .where({
              product_code: input.productCode,
              billing_account_id: input.billingAccountId,
              meter_code: input.meterCode,
              grant_type: input.grantType,
              source_type: input.sourceType,
              source_id: input.sourceId
            })
            .first()
        : null;
    const existing = canonical ?? await this.findLegacyGooglePeriodGrant(input, input.periodStart);
    if (existing) {
      return this.db('billing_credit_grants as grant')
        .leftJoin('billing_accounts as account', 'account.id', 'grant.billing_account_id')
        .select('grant.*', 'account.external_account_id as external_account_id')
        .where('grant.id', existing.id)
        .first() as Promise<Record<string, unknown>>;
    }
    const id = await insertAndReturnId(this.db, 'billing_credit_grants', row);
    await this.refreshBalance(input.productCode, input.billingAccountId, input.meterCode);
    return this.db('billing_credit_grants as grant')
      .leftJoin('billing_accounts as account', 'account.id', 'grant.billing_account_id')
      .select('grant.*', 'account.external_account_id as external_account_id')
      .where('grant.id', id)
      .first() as Promise<Record<string, unknown>>;
  }

  private async findLegacyGooglePeriodGrant(
    input: { productCode: string; billingAccountId: number; sourceProvider?: string | null | undefined;
      sourceType?: string | null | undefined; sourceId?: string | null | undefined; meterCode?: string },
    periodStart?: Date | null
  ): Promise<Record<string, unknown> | undefined> {
    if (input.sourceProvider !== 'google_play' || input.sourceType !== 'subscription') return;
    const identity = /^google_play:(test|production):([a-f0-9]{64}):([a-f0-9]{64})$/.exec(input.sourceId ?? '');
    if (!identity) return;
    const [, environment, token, order] = identity;
    const scoped = `google_play:${environment}:${token}:`;
    const legacy = `google_play:${token}:`;
    const legacyOrder = legacy + order;
    const query = this.db('billing_credit_grants').where({
      product_code: input.productCode, billing_account_id: input.billingAccountId,
      source_provider: 'google_play', source_type: 'subscription', grant_type: 'monthly_subscription'
    }).where(group => {
      group.where('source_id', legacyOrder).orWhere(fallback => {
        fallback.where(keys => {
          for (const prefix of [scoped, legacy]) {
            keys.orWhere('source_id', prefix + token).orWhereLike('source_id', prefix + '____-__-__T%');
          }
        });
        if (periodStart) {
          const end = new WorkLeaseDao(this.db).timestampExpression('period_end');
          fallback.where(time => {
            time.whereNull('period_end').orWhere(end, '>', periodStart);
          });
        }
      });
    });
    if (input.meterCode) query.where('meter_code', input.meterCode);
    let exact;
    for (const row of await query) {
      const owner = parseJson<Record<string, unknown> | null>(row.metadata_json, null)?.providerEnvironment;
      // Unscoped grants for a positively identified different environment are unrelated.
      if (row.source_id.startsWith(legacy) && (owner === 'test' || owner === 'production') && owner !== environment) continue;
      if (row.source_id === legacyOrder && owner === environment && !exact) {
        exact = row;
      } else {
        conflict('An earlier Google Play allowance needs order reconciliation.', 'google_play_period_identity_ambiguous');
      }
    }
    return exact;
  }

  async reactivateIncludedCreditAllowance(input: {
    productCode: string; billingAccountId: number; grantId: number; billingSubscriptionId: number;
  }): Promise<void> {
    if (!this.accountLocked)
      return this.withAccount(input.productCode,input.billingAccountId,dao=>dao.reactivateIncludedCreditAllowance(input));
    await this.requireActiveAccount(input.billingAccountId);
    const now=new WorkLeaseDao(this.db).nowExpression();
    const subscription=await this.db('billing_subscriptions').where({id:input.billingSubscriptionId,
      product_code:input.productCode,billing_account_id:input.billingAccountId}).whereIn('status',['active','trialing'])
      .where('current_period_start','<=',now).where(q=>{ q.whereNull('current_period_end').orWhere('current_period_end','>',now); }).first();
    if (!subscription) conflict('Verified current subscription is required to reactivate its allowance.');
    const grant=await this.db('billing_credit_grants').where({id:input.grantId,product_code:input.productCode,
      billing_account_id:input.billingAccountId,grant_type:'monthly_subscription',source_type:'subscription',period_start:subscription.current_period_start})
      .whereIn('status',['active','expired']).first();
    if (!grant || !belongsToSubscription({provider:String(subscription.provider),providerEnvironment:subscription.provider_environment,
      providerSubscriptionId:String(subscription.provider_subscription_id),sourceProvider:grant.source_provider,
      sourceId:grant.source_id,metadata:parseJson(grant.metadata_json,{})}))
      conflict('Only the verified subscription current unexpired allowance can be reactivated.');
    const end=parseDateValue(grant.period_end),expiry=parseDateValue(grant.expires_at),instant=await new WorkLeaseDao(this.db).now();
    if (!end) conflict('Recorded allowance period is required before reactivation.');
    // Natural expiry is not a fulfillment failure and never authorizes refilling credits.
    if (end<=instant || (expiry && expiry<=instant)) return;
    const changed=await this.db('billing_credit_grants').where({id:grant.id}).where('period_end','>',now)
      .where(q=>{ q.whereNull('expires_at').orWhere('expires_at','>',now); }).update({status:'active',updated_at:this.db.fn.now()});
    if (!changed) return;
    await this.refreshBalance(input.productCode,input.billingAccountId,String(grant.meter_code));
    await new WorkLeaseDao(this.db).assertExecutionAuthority();
  }

  async rescheduleIncludedCreditAllowance(input: {
    productCode: string; billingAccountId: number; grantId: number; replacementAccessGrantId: number;
  }): Promise<void> {
    if (!this.accountLocked)
      return this.withAccount(input.productCode,input.billingAccountId,dao=>dao.rescheduleIncludedCreditAllowance(input));
    await this.requireActiveAccount(input.billingAccountId);
    const access=await this.db('billing_plan_access_grants').where({id:input.replacementAccessGrantId,
      product_code:input.productCode,billing_account_id:input.billingAccountId,status:'active',reason_code:'missed_subscription_period'})
      .where('expires_at','>',new WorkLeaseDao(this.db).nowExpression()).first();
    const grant=await this.db('billing_credit_grants').where({id:input.grantId,product_code:input.productCode,
      billing_account_id:input.billingAccountId,grant_type:'monthly_subscription',source_type:'subscription'}).first();
    if (!access || !grant || !['active','expired'].includes(String(grant.status)))
      conflict('Replacement access and its existing allowance must be verified before rescheduling.');
    const metadata=parseJson<Record<string,unknown>>(grant.metadata_json,{});
    // Move the unused allowance with the service owed; never refill it or change rollover policy.
    const expiry=isIncludedCreditRolloverEnabled(metadata) ? grant.expires_at : access.expires_at;
    const expired=expiry && new Date(expiry as string | Date)<=await new WorkLeaseDao(this.db).now();
    await this.db('billing_credit_grants').where({id:grant.id}).update({expires_at:expiry ?? null,
      status:expired ? 'expired' : 'active',updated_at:this.db.fn.now(),metadata_json:stringifyJson({...metadata,
        missedPeriodAccessEndsAt:new Date(access.expires_at as string | Date).toISOString(),missedPeriodAccessGrantId:Number(access.id)})});
    await this.refreshBalance(input.productCode,input.billingAccountId,String(grant.meter_code));
    await new WorkLeaseDao(this.db).assertExecutionAuthority();
  }

  async revokeUnspentBySource(input: {
    productCode: string;
    billingAccountId: number;
    sourceProvider: string;
    sourceType: string;
    sourceId: string;
    grantRowId?: number;
    reason: string;
  }): Promise<{ grantId: string | null; revokedAmount: number; consumedAmount: number; alreadyRevoked: boolean }> {
    if (!this.accountLocked)
      return this.withAccount(input.productCode, input.billingAccountId, (dao) => dao.revokeUnspentBySource(input));
    const result = await this.inTransaction(async (transaction) => {
      const query = transaction('billing_credit_grants').where({
        product_code: input.productCode,
        billing_account_id: input.billingAccountId,
        source_provider: input.sourceProvider,
        source_type: input.sourceType,
        source_id: input.sourceId
      });
      if (input.grantRowId !== undefined) query.andWhere({ id: input.grantRowId });
      if (!String(transaction.client.config.client).toLowerCase().includes('sqlite')) query.forUpdate();
      const grant = await query.first() ?? (input.grantRowId === undefined ? await this.findLegacyGooglePeriodGrant(input) : undefined);
      if (!grant) {
        return { grantId: null, revokedAmount: 0, consumedAmount: 0, meterCode: null, alreadyRevoked: false };
      }
      if (grant.status === 'revoked') {
        const metadata = parseJson<Record<string, unknown>>(grant.metadata_json, {});
        return {
          grantId: String(grant.grant_id),
          revokedAmount: nonNegativeNumber(metadata.revokedAmount),
          consumedAmount: nonNegativeNumber(metadata.consumedAmount),
          meterCode: String(grant.meter_code),
          alreadyRevoked: true
        };
      }
      const revokedAmount = Math.max(0, Number(grant.remaining_amount ?? 0));
      const consumedAmount = Math.max(0, Number(grant.original_amount ?? 0) - revokedAmount);
      const existingMetadata = parseJson<Record<string, unknown>>(grant.metadata_json, {});
      await transaction('billing_credit_grants')
        .where({ id: grant.id })
        .update({
          remaining_amount: 0,
          status: 'revoked',
          expires_at: transaction.fn.now(),
          metadata_json: stringifyJson({
            ...existingMetadata,
            expiresAtBeforeRevocation: grant.expires_at ?? null,
            revokedReason: input.reason,
            revokedAmount,
            consumedAmount
          }),
          updated_at: transaction.fn.now()
        });
      return {
        grantId: String(grant.grant_id),
        revokedAmount,
        consumedAmount,
        meterCode: String(grant.meter_code),
        alreadyRevoked: false
      };
    });
    if (result.meterCode) {
      await this.refreshBalance(input.productCode, input.billingAccountId, result.meterCode);
    }
    return {
      grantId: result.grantId,
      revokedAmount: result.revokedAmount,
      consumedAmount: result.consumedAmount,
      alreadyRevoked: result.alreadyRevoked
    };
  }

  async reinstateUnspentBySource(input: {
    productCode: string; billingAccountId: number; sourceProvider: string; sourceType: string; sourceId: string;
  }): Promise<void> {
    if (!this.accountLocked) return this.withAccount(input.productCode,input.billingAccountId,dao=>dao.reinstateUnspentBySource(input));
    await this.requireActiveAccount(input.billingAccountId);
    const grant = await this.db('billing_credit_grants').where({product_code:input.productCode,
      billing_account_id:input.billingAccountId,source_provider:input.sourceProvider,source_type:input.sourceType,
      source_id:input.sourceId,status:'revoked'}).first();
    if (!grant) return;
    const metadata = parseJson<Record<string,unknown>>(grant.metadata_json,{});
    // Restore the unspent amount, never the original allowance or credits already used.
    if (!String(metadata.revokedReason ?? '').startsWith('Apple')) return;
    const expiry = Object.hasOwn(metadata,'expiresAtBeforeRevocation') ? metadata.expiresAtBeforeRevocation :
      isIncludedCreditRolloverEnabled(metadata) ? null : metadata.missedPeriodAccessEndsAt ?? grant.period_end;
    const expired = expiry !== null && new Date(expiry as string | number | Date) <= await new WorkLeaseDao(this.db).now();
    await this.db('billing_credit_grants').where({id:grant.id}).update({status:expired ? 'expired' : 'active',
      remaining_amount:nonNegativeNumber(metadata.revokedAmount),expires_at:expiry ?? null,
      metadata_json:stringifyJson({...metadata,appleRefundReversed:true}),updated_at:this.db.fn.now()});
    await this.refreshBalance(input.productCode,input.billingAccountId,String(grant.meter_code));
  }

  async reserve(input: ReserveUsageInput): Promise<Record<string, unknown>> {
    if (!this.accountLocked)
      return this.withAccount(input.productCode, input.billingAccountId, (dao) => dao.reserve(input));
    await this.requireActiveAccount(input.billingAccountId);
    const existing = await this.db('billing_usage_reservations')
      .where({
        product_code: input.productCode,
        billing_account_id: input.billingAccountId,
        idempotency_key: input.idempotencyKey
      })
      .first();
    if (existing) {
      if (
        existing.meter_code !== input.meterCode ||
        existing.feature_key !== input.featureKey ||
        Number(existing.reserved_quantity) !== input.quantity ||
        existing.external_account_id !== input.externalAccountId
      ) {
        conflict('Reservation idempotency key was already used with different inputs.');
      }
      return existing;
    }

    const available = await this.available(input.productCode, input.billingAccountId, input.meterCode);

    if (available < input.quantity) {
      conflict(`Insufficient ${input.meterCode}. Needed ${input.quantity}, available ${available}.`, 'usage_credits_insufficient');
    }

    const row = {
      reservation_id: `res_${randomUUID()}`,
      product_code: input.productCode,
      billing_account_id: input.billingAccountId,
      external_account_id: input.externalAccountId,
      meter_code: input.meterCode,
      feature_key: input.featureKey,
      reserved_quantity: input.quantity,
      status: 'reserved',
      idempotency_key: input.idempotencyKey,
      expires_at: input.expiresAt,
      metadata_json: stringifyJson(input.metadata ?? {})
    };
    const id = await insertAndReturnId(this.db, 'billing_usage_reservations', row);
    await this.refreshBalance(input.productCode, input.billingAccountId, input.meterCode);
    return this.db('billing_usage_reservations').where({ id }).first() as Promise<Record<string, unknown>>;
  }

  async reservationAccount(productCode: string, reservationId: string): Promise<string> {
    const row = await this.db('billing_usage_reservations')
      .where({ product_code: productCode, reservation_id: reservationId })
      .first();
    if (!row) notFound('Usage reservation was not found for this product.');
    return String(row.external_account_id);
  }

  async commit(input: CommitUsageInput): Promise<{ event: Record<string, unknown>; remainingQuantity: number }> {
    if (!this.accountLocked) {
      const candidate = await this.findReservation(input);
      return this.withAccount(String(candidate.product_code), Number(candidate.billing_account_id), (dao) =>
        dao.commit(input)
      );
    }
    return this.inTransaction(async (trx) => {
      const reservation = await trx('billing_usage_reservations')
        .where({ reservation_id: input.reservationId })
        .first();
      if (!reservation || (input.productCode && reservation.product_code !== input.productCode)
        || (input.accountId && reservation.external_account_id !== input.accountId))
        notFound('Usage reservation was not found.');
      await this.requireActiveAccount(Number(reservation.billing_account_id));
      await this.expireStaleForAccountMeter(
        String(reservation.product_code),
        Number(reservation.billing_account_id),
        String(reservation.meter_code),
        new Date()
      );
      const current = await this.findReservation(input);
      const existingEvent = await trx('billing_usage_events').where({ reservation_id: input.reservationId }).first();
      if (existingEvent) {
        if (input.actualQuantity !== undefined && Number(existingEvent.quantity) !== input.actualQuantity)
          conflict('Committed usage differs from the original commit.');
        const remaining = await this.available(
          String(reservation.product_code),
          Number(reservation.billing_account_id),
          String(reservation.meter_code)
        );
        return { event: existingEvent, remainingQuantity: remaining };
      }
      if (current.status !== 'reserved') conflict(`Usage reservation is ${String(current.status)}.`);

      const actualQuantity = Math.max(0, input.actualQuantity ?? Number(reservation.reserved_quantity));
      if (actualQuantity > Number(reservation.reserved_quantity)) {
        conflict('Committed usage cannot exceed the reserved quantity.');
      }
      await this.expireInactiveSubscriptionGrantsInTransaction(
        trx,
        String(reservation.product_code),
        Number(reservation.billing_account_id),
        String(reservation.meter_code)
      );
      const grants = await this.activeGrantsForSpend(
        trx,
        String(reservation.product_code),
        Number(reservation.billing_account_id),
        String(reservation.meter_code)
      );
      let remainingToSpend = actualQuantity;
      for (const grant of grants) {
        if (remainingToSpend <= 0) break;
        const spend = Math.min(remainingToSpend, Number(grant.remaining_amount));
        remainingToSpend -= spend;
        await trx('billing_credit_grants')
          .where({ id: grant.id })
          .update({
            remaining_amount: Number(grant.remaining_amount) - spend,
            updated_at: trx.fn.now()
          });
      }
      if (remainingToSpend > 0) conflict(`Insufficient ${String(reservation.meter_code)} to commit usage.`);

      const usageEventId = `usage_${randomUUID()}`;
      const eventRow = {
        usage_event_id: usageEventId,
        product_code: reservation.product_code,
        billing_account_id: reservation.billing_account_id,
        external_account_id: reservation.external_account_id,
        meter_code: reservation.meter_code,
        feature_key: reservation.feature_key,
        quantity: actualQuantity,
        source: 'reservation',
        reservation_id: input.reservationId,
        provider_request_id: input.providerRequestId ?? null,
        model: input.model ?? null,
        input_tokens: input.inputTokens ?? null,
        cached_input_tokens: input.cachedInputTokens ?? null,
        cache_write_tokens: input.cacheWriteTokens ?? null,
        output_tokens: input.outputTokens ?? null,
        pricing_policy_version: input.pricingPolicyVersion ?? null,
        idempotency_key: input.idempotencyKey ?? input.reservationId,
        metadata_json: stringifyJson(input.metadata ?? {}),
        occurred_at: trx.fn.now()
      };
      await trx('billing_usage_events').insert(eventRow);
      await trx('billing_usage_reservations')
        .where({ reservation_id: input.reservationId, status: 'reserved' })
        .update({
          status: 'committed',
          committed_quantity: actualQuantity,
          updated_at: trx.fn.now()
        });
      await this.upsertDaily(trx, {
        productCode: String(reservation.product_code),
        billingAccountId: Number(reservation.billing_account_id),
        meterCode: String(reservation.meter_code),
        featureKey: String(reservation.feature_key),
        quantity: actualQuantity
      });
      if (
        configService.getString('usage.sink') === 'metronome' &&
        configService.getBoolean('usage.metronome.enabled')
      ) {
        await trx('billing_usage_outbox')
          .insert({ usage_event_id: usageEventId, sink: 'metronome' })
          .onConflict(['usage_event_id', 'sink'])
          .ignore();
      }
      const event = (await trx('billing_usage_events').where({ usage_event_id: usageEventId }).first()) as Record<
        string,
        unknown
      >;
      const remaining = await this.refreshBalanceInTransaction(
        trx,
        String(reservation.product_code),
        Number(reservation.billing_account_id),
        String(reservation.meter_code)
      );
      return { event, remainingQuantity: remaining.remaining };
    });
  }

  private async findReservation(input: {
    reservationId: string;
    productCode?: string | undefined;
    accountId?: string | undefined;
  }): Promise<Record<string, unknown>> {
    const row = await this.db('billing_usage_reservations').where({ reservation_id: input.reservationId }).first();
    if (!row || (input.productCode && row.product_code !== input.productCode)
      || (input.accountId && row.external_account_id !== input.accountId))
      notFound('Usage reservation was not found.');
    return row;
  }

  async release(input: ReleaseUsageInput): Promise<void> {
    const reservation = await this.db('billing_usage_reservations')
      .where({ reservation_id: input.reservationId })
      .first();
    if ((input.productCode && (!reservation || reservation.product_code !== input.productCode))
      || (input.accountId && (!reservation || reservation.external_account_id !== input.accountId)))
      notFound('Usage reservation was not found.');
    if (!reservation) return;
    if (!this.accountLocked)
      return this.withAccount(String(reservation.product_code), Number(reservation.billing_account_id), (dao) =>
        dao.release(input)
      );
    if (reservation.status !== 'reserved') return;
    await this.expireStaleForAccountMeter(
      String(reservation.product_code),
      Number(reservation.billing_account_id),
      String(reservation.meter_code),
      new Date()
    );
    await this.db('billing_usage_reservations')
      .where({ reservation_id: input.reservationId, status: 'reserved' })
      .update({
        status: 'released',
        released_at: this.db.fn.now(),
        release_reason: input.reason ?? null,
        updated_at: this.db.fn.now()
      });
    await this.refreshBalance(
      String(reservation.product_code),
      Number(reservation.billing_account_id),
      String(reservation.meter_code)
    );
  }

  async expireStale(now = new Date()): Promise<number> {
    // Discover candidates without locks, then recheck under each account's lock.
    let count = 0;
    for (const table of ['billing_usage_reservations', 'billing_credit_grants']) {
      let cursor = 0;
      for (;;) {
        const rows = await this.db(table)
          .where('id', '>', cursor)
          .where({ status: table === 'billing_usage_reservations' ? 'reserved' : 'active' })
          .where('expires_at', '<', now)
          .orderBy('id')
          .limit(100);
        if (!rows.length) break;
        const accountMeters = new Map(
          rows.map((row) => [JSON.stringify([row.product_code, row.billing_account_id, row.meter_code]), row])
        );
        for (const row of accountMeters.values()) {
          count += await this.withAccount(String(row.product_code), Number(row.billing_account_id), async (dao) => {
            const expired = await dao.expireStaleForAccountMeter(
              String(row.product_code),
              Number(row.billing_account_id),
              String(row.meter_code),
              now
            );
            await dao.refreshBalance(String(row.product_code), Number(row.billing_account_id), String(row.meter_code));
            return expired;
          });
        }
        cursor = Number(rows[rows.length - 1].id);
      }
    }
    return count;
  }

  async summary(productCode: string, accountId: string, meterCode: string): Promise<Record<string, unknown>> {
    const candidate = await this.db('billing_accounts')
      .select('id')
      .where({ product_code: productCode, external_account_id: accountId })
      .first();
    if (!candidate) return emptyUsageSummary();
    const billingAccountId = Number(candidate.id);
    return this.withAccount(productCode, billingAccountId, async (dao, account) => {
      // The external identity may have been detached while waiting for the account lock.
      if (account.external_account_id !== accountId) return emptyUsageSummary();
      await dao.expireStaleForAccountMeter(productCode, billingAccountId, meterCode, new Date());
      const balance = await dao.refreshBalance(productCode, billingAccountId, meterCode);
      // One transaction owns one connection. Recheck access after reading the
      // history so a period transition can still invalidate this snapshot.
      const grants = await dao.listGrants({ productCode, accountId, meterCode });
      const events = await dao.listEvents({ productCode, accountId, meterCode }, 50);
      const daily = await dao.db('billing_usage_daily_summaries')
        .where({ product_code: productCode, billing_account_id: billingAccountId, meter_code: meterCode })
        .orderBy('summary_date', 'desc')
        .limit(45);
      const activeSubscription = await dao.findIncludedCreditAccess(dao.db, productCode, billingAccountId);
      return { account, grants, events, daily, balance, activeSubscription };
    });
  }

  listGrants(
    filters: { productCode?: string | undefined; accountId?: string | undefined; meterCode?: string | undefined } = {}
  ): Promise<Record<string, unknown>[]> {
    const query = this.db('billing_credit_grants as grant')
      .leftJoin('billing_accounts as account', 'account.id', 'grant.billing_account_id')
      .select('grant.*', 'account.external_account_id as external_account_id')
      .orderBy('grant.updated_at', 'desc')
      .limit(500);
    if (filters.productCode) query.where('grant.product_code', filters.productCode);
    if (filters.accountId) query.where('account.external_account_id', filters.accountId);
    if (filters.meterCode) query.where('grant.meter_code', filters.meterCode);
    return query;
  }

  listEvents(
    filters: {
      productCode?: string | undefined;
      accountId?: string | undefined;
      meterCode?: string | undefined;
      featureKey?: string | undefined;
    } = {},
    limit = 500
  ): Promise<Record<string, unknown>[]> {
    const query = this.db('billing_usage_events').orderBy('occurred_at', 'desc').limit(limit);
    if (filters.productCode) query.where('product_code', filters.productCode);
    if (filters.accountId) query.where('external_account_id', filters.accountId);
    if (filters.meterCode) query.where('meter_code', filters.meterCode);
    if (filters.featureKey) query.where('feature_key', filters.featureKey);
    return query;
  }

  listOutbox(
    filters: { status?: string | undefined; sink?: string | undefined } = {}
  ): Promise<Record<string, unknown>[]> {
    const query = this.db('billing_usage_outbox').orderBy('updated_at', 'desc').limit(500);
    if (filters.status) query.where('status', filters.status);
    if (filters.sink) query.where('sink', filters.sink);
    return query;
  }

  retryOutbox(id: number): Promise<number> {
    return this.db('billing_usage_outbox')
      .where({ id })
      .where((builder) => {
        builder.whereNull('locked_until').orWhere('locked_until', '<=', new WorkLeaseDao(this.db).nowExpression());
      })
      .where((builder) => {
        builder.where('status', 'dead_letter').orWhere((failed) => {
          failed.where('status', 'retrying').whereNotNull('last_error').whereNot('last_error', '');
        });
      })
      .update({
        status: 'pending',
        claim_token: null,
        locked_by: null,
        locked_until: null,
        next_attempt_at: this.db.fn.now(),
        last_error: null,
        updated_at: this.db.fn.now()
      });
  }

  async claimOutbox(sink: 'metronome', limit: number, owner: string): Promise<UsageExportRow[]> {
    return this.db.transaction(async (transaction) => {
      const leases = new WorkLeaseDao(transaction);
      const now = await leases.now();

      const query = transaction('billing_usage_outbox')
        .where({ sink })
        .whereIn('status', ['pending', 'retrying'])
        .where(leases.timestampExpression('next_attempt_at'), '<=', leases.nowExpression())
        .where((builder) => {
          builder.whereNull('locked_until').orWhere('locked_until', '<=', now);
        })
        .orderBy('id')
        .limit(limit);

      if (transaction.client.config.client === 'pg') query.forUpdate().skipLocked();
      const rows = await query;
      const claimed: UsageExportRow[] = [];

      for (const row of rows) {
        const event = await transaction('billing_usage_events').where({ usage_event_id: row.usage_event_id }).first();
        const tooOld = event && now.getTime() - parseDateValue(event.occurred_at)!.getTime() > 30 * 86400_000;
        if (!event || tooOld || Number(row.cycle_attempts) >= configService.getNumber('usage.exporter.maxAttempts')) {
          await transaction('billing_usage_outbox').where({ id: row.id }).update({
            status: 'dead_letter',
            claim_token: null,
            locked_by: null,
            locked_until: null,
            last_error: 'Usage export requires operator review: missing event, retry age, or attempt limit.',
            updated_at: now
          });
          continue;
        }
        const claim = await leases.issue(owner);
        await transaction('billing_usage_outbox')
          .where({ id: row.id })
          .update({
            status: 'retrying',
            claim_token: claim.token,
            locked_by: claim.owner,
            locked_until: claim.expiresAt,
            attempts: transaction.raw('attempts + 1'),
            cycle_attempts: transaction.raw('cycle_attempts + 1'),
            updated_at: now
          });
        const outbox = await transaction('billing_usage_outbox').where({ id: row.id }).first();
        claimed.push({ outbox, event, claim });
      }
      return claimed;
    });
  }

  renewOutbox(id: number, claim: WorkLease): Promise<boolean> {
    return new WorkLeaseDao(this.db).renew('billing_usage_outbox', { id }, claim, 'status', 'retrying');
  }

  async markOutboxExported(id: number, claim: WorkLease): Promise<boolean> {
    const changed = await new WorkLeaseDao(this.db)
      .owned('billing_usage_outbox', { id }, claim, 'status', 'retrying')
      .update({
        status: 'exported',
        exported_at: this.db.fn.now(),
        updated_at: this.db.fn.now(),
        last_error: null,
        claim_token: null,
        locked_by: null,
        locked_until: null
      });
    return changed === 1;
  }

  async markOutboxFailed(
    id: number,
    claim: WorkLease,
    error: unknown,
    retryable: boolean,
    nextAttemptAt?: Date
  ): Promise<boolean> {
    const changed = await new WorkLeaseDao(this.db)
      .owned('billing_usage_outbox', { id }, claim, 'status', 'retrying')
      .update({
        status: retryable ? 'retrying' : 'dead_letter',
        next_attempt_at: nextAttemptAt ?? new Date(Date.now() + 60_000),
        last_error: JSON.stringify(safeErrorMetadata(error)),
        updated_at: this.db.fn.now(),
        claim_token: null,
        locked_by: null,
        locked_until: null
      });
    return changed === 1;
  }

  private async activeGrantsForSpend(
    trx: Knex.Transaction,
    productCode: string,
    billingAccountId: number,
    meterCode: string
  ): Promise<Record<string, unknown>[]> {
    const query = trx('billing_credit_grants')
      .where({
        product_code: productCode,
        billing_account_id: billingAccountId,
        meter_code: meterCode,
        status: 'active'
      })
      .where('remaining_amount', '>', 0)
      .where((builder) => {
        builder.whereNull('period_start').orWhere('period_start', '<=', new Date());
      })
      .orderByRaw(
        "case grant_type when 'monthly_subscription' then 0 when 'promo' then 1 when 'admin_grant' then 2 else 3 end"
      )
      .orderByRaw("case when grant_type = 'monthly_subscription' then period_start else null end asc")
      .orderBy('expires_at', 'asc')
      .orderBy('id', 'asc');
    if (!(await this.findIncludedCreditAccess(trx, productCode, billingAccountId))) {
      query.where((builder) => {
        builder
          .whereNot('grant_type', 'monthly_subscription')
          .orWhereNull('source_type')
          .orWhereNot('source_type', 'subscription');
      });
    }
    if (!String(trx.client.config.client).includes('sqlite')) query.forUpdate();
    return query;
  }

  private async upsertDaily(
    trx: Knex.Transaction,
    input: { productCode: string; billingAccountId: number; meterCode: string; featureKey: string; quantity: number }
  ): Promise<void> {
    const date = new Date().toISOString().slice(0, 10);
    const existing = await trx('billing_usage_daily_summaries')
      .where({
        product_code: input.productCode,
        billing_account_id: input.billingAccountId,
        meter_code: input.meterCode,
        feature_key: input.featureKey,
        summary_date: date
      })
      .first();
    if (existing) {
      await trx('billing_usage_daily_summaries')
        .where({ id: existing.id })
        .update({
          quantity: Number(existing.quantity) + input.quantity,
          event_count: Number(existing.event_count) + 1,
          updated_at: trx.fn.now()
        });
    } else {
      await trx('billing_usage_daily_summaries').insert({
        product_code: input.productCode,
        billing_account_id: input.billingAccountId,
        meter_code: input.meterCode,
        feature_key: input.featureKey,
        summary_date: date,
        quantity: input.quantity,
        event_count: 1
      });
    }
  }

  private async refreshBalance(
    productCode: string,
    billingAccountId: number,
    meterCode: string
  ): Promise<UsageBalance> {
    return this.inTransaction((trx) => this.refreshBalanceInTransaction(trx, productCode, billingAccountId, meterCode));
  }

  private async expireStaleForAccountMeter(
    productCode: string,
    billingAccountId: number,
    meterCode: string,
    now: Date
  ): Promise<number> {
    return this.inTransaction(async (trx) => {
      const expiredReservations = await trx('billing_usage_reservations')
        .where({
          product_code: productCode,
          billing_account_id: billingAccountId,
          meter_code: meterCode,
          status: 'reserved'
        })
        .where('expires_at', '<', now)
        .update({ status: 'expired', updated_at: trx.fn.now() });
      const staleGrantCandidates = await trx('billing_credit_grants')
        .where({
          product_code: productCode,
          billing_account_id: billingAccountId,
          meter_code: meterCode,
          status: 'active'
        })
        .whereNotNull('expires_at')
        .where('expires_at', '<', now);
      const staleGrantIds = staleGrantCandidates
        .filter((row) => !isIncludedCreditRolloverEnabled(parseJson<Record<string, unknown>>(row.metadata_json, {})))
        .map((row) => Number(row.id));
      if (staleGrantIds.length > 0) {
        await trx('billing_credit_grants')
          .whereIn('id', staleGrantIds)
          .update({ status: 'expired', updated_at: trx.fn.now() });
      }
      await this.expireInactiveSubscriptionGrantsInTransaction(trx, productCode, billingAccountId, meterCode);
      return expiredReservations + staleGrantIds.length;
    });
  }

  private async expireInactiveSubscriptionGrantsInTransaction(
    trx: Knex.Transaction,
    productCode: string,
    billingAccountId: number,
    meterCode: string
  ): Promise<void> {
    const grants = await trx('billing_credit_grants')
      .select('id', 'source_provider', 'source_id', 'metadata_json', 'expires_at')
      .where({
        product_code: productCode,
        billing_account_id: billingAccountId,
        meter_code: meterCode,
        grant_type: 'monthly_subscription',
        source_type: 'subscription',
        status: 'active'
      });

    if (grants.length === 0) return;

    const activeSubscription = await this.findIncludedCreditAccess(trx, productCode, billingAccountId);
    const provider = activeSubscription?.provider ? String(activeSubscription.provider) : null;
    const providerEnvironment = activeSubscription?.provider_environment
      ? String(activeSubscription.provider_environment)
      : null;
    const subscriptionId = activeSubscription?.provider_subscription_id
      ? String(activeSubscription.provider_subscription_id)
      : null;
    const expiredIds = grants
      .filter((grant) => {
        const metadata = parseJson<Record<string, unknown>>(grant.metadata_json, {});
        if (isIncludedCreditRolloverEnabled(metadata)) return false;
        // A verified refund reversal restores this exact allowance through its original
        // expiry, even if another subscription currently supplies account access.
        if (grant.source_provider === 'apple' && metadata.appleRefundReversed === true && grant.expires_at &&
            new Date(grant.expires_at as string | Date).getTime() > Date.now()) return false;
        if (typeof metadata.missedPeriodAccessEndsAt === 'string' &&
            Date.parse(metadata.missedPeriodAccessEndsAt) > Date.now()) return false;
        if (!provider || !subscriptionId) return true;
        return !belongsToSubscription({
          provider,
          providerEnvironment,
          providerSubscriptionId: subscriptionId,
          sourceProvider: grant.source_provider ? String(grant.source_provider) : null,
          sourceId: grant.source_id ? String(grant.source_id) : null,
          metadata
        });
      })
      .map((grant) => Number(grant.id));

    if (expiredIds.length === 0) return;

    await trx('billing_credit_grants')
      .whereIn('id', expiredIds)
      .update({ status: 'expired', updated_at: trx.fn.now() });
  }

  private async refreshBalanceInTransaction(
    trx: Knex.Transaction,
    productCode: string,
    billingAccountId: number,
    meterCode: string
  ): Promise<UsageBalance> {
    const { balance, nullablePeriodId } = await this.balanceInTransaction(trx, productCode, billingAccountId, meterCode);
    const row = {
      product_code: productCode,
      billing_account_id: billingAccountId,
      meter_code: meterCode,
      period_start: balance.periodStart,
      period_end: balance.periodEnd,
      granted: balance.granted,
      used: balance.used,
      reserved: balance.reserved,
      remaining: balance.remaining
    };

    if (row.period_start === null || row.period_end === null) {
      if (nullablePeriodId != null) {
        await trx('billing_usage_period_balances')
          .where({ id: nullablePeriodId })
          .update({ ...row, updated_at: trx.fn.now() });
      } else {
        await trx('billing_usage_period_balances').insert(row);
      }
      return balance;
    }

    await trx('billing_usage_period_balances')
      .insert(row)
      .onConflict(['product_code', 'billing_account_id', 'meter_code', 'period_start', 'period_end'])
      .merge({
        granted: row.granted,
        used: row.used,
        reserved: row.reserved,
        remaining: row.remaining,
        updated_at: trx.fn.now()
      });
    return balance;
  }

  private async balanceInTransaction(
    trx: Knex.Transaction,
    productCode: string,
    billingAccountId: number,
    meterCode: string
  ): Promise<{ balance: UsageBalance; nullablePeriodId: number | string | null }> {
    const grants = await trx('billing_credit_grants').where({
      product_code: productCode,
      billing_account_id: billingAccountId,
      meter_code: meterCode,
      status: 'active'
    });
    const activeSubscription = await this.findIncludedCreditAccess(trx, productCode, billingAccountId);
    const startedGrants = grants.filter(hasGrantStarted);
    const spendableGrants = activeSubscription
      ? startedGrants
      : startedGrants.filter((row) => !isSubscriptionIncludedGrant(row));
    const scope = { product_code: productCode, billing_account_id: billingAccountId, meter_code: meterCode };
    const periodStart = parseDateValue(activeSubscription?.current_period_start);
    const periodEnd = parseDateValue(activeSubscription?.current_period_end);
    // A nullable period cannot use ON CONFLICT. Resolve its existing row in
    // the same statement as the totals, still under the account lock.
    const nullablePeriod = periodStart === null || periodEnd === null
      ? trx('billing_usage_period_balances').select('id')
        .where({ ...scope, period_start: periodStart, period_end: periodEnd }).limit(1).as('period_id')
      : trx.raw('null as period_id');
    // Independent aggregates avoid multiplying rows when both events and holds exist.
    const [totals] = await trx.select<{ used: number | string | null; reserved: number | string | null; period_id: number | string | null }[]>(
      nullablePeriod,
      trx('billing_usage_events').where(scope).sum('quantity').as('used'),
      trx('billing_usage_reservations').where({ ...scope, status: 'reserved' }).sum('reserved_quantity').as('reserved')
    );
    const granted = grants.reduce((sum, row) => sum + Number(row.original_amount ?? 0), 0);
    const remainingGrants = spendableGrants.reduce((sum, row) => sum + Number(row.remaining_amount ?? 0), 0);
    const reserved = Number(totals?.reserved ?? 0);
    const balance = {
      granted,
      used: Number(totals?.used ?? 0),
      reserved,
      remaining: Math.max(0, remainingGrants - reserved),
      periodStart,
      periodEnd
    };
    return { balance, nullablePeriodId: totals?.period_id ?? null };
  }

  private async findIncludedCreditAccess(
    db: Knex | Knex.Transaction,
    productCode: string,
    billingAccountId: number
  ): Promise<Record<string, unknown> | undefined> {
    const now = new Date();
    const subscription = db('billing_subscriptions')
      .where({ product_code: productCode, billing_account_id: billingAccountId })
      .whereIn('status', ['active', 'trialing'])
      .where(periodOpen(db, 'current_period_end', now))
      .orderByRaw('case when current_period_end is null then 1 else 0 end')
      .orderBy('current_period_end', 'desc')
      .orderBy('updated_at', 'desc')
      .limit(1);
    const replacement = db('billing_plan_access_grants').select('starts_at', 'expires_at')
      .where({ product_code: productCode, billing_account_id: billingAccountId, status: 'active',
        reason_code: 'missed_subscription_period' })
      .where('starts_at', '<=', now).where('expires_at', '>', now).orderBy('expires_at', 'desc').limit(1);

    // Compare both alternatives at one instant. A live subscription always
    // wins, including when its end date is open. Keep its provider metadata.
    const row = await db.from(db.select(db.raw('1 as seed')).as('anchor'))
      .leftJoin(subscription.as('subscription'), db.raw('true'))
      .leftJoin(replacement.as('replacement'), function () { this.onNull('subscription.id'); })
      .select('subscription.*', 'replacement.starts_at as replacement_start', 'replacement.expires_at as replacement_end')
      .first();
    const { replacement_start, replacement_end, ...current } = row;
    if (current.id != null) return current;
    return replacement_end == null ? undefined : { current_period_start: replacement_start, current_period_end: replacement_end };
  }

  private async spendableGrants(
    db: Knex | Knex.Transaction,
    productCode: string,
    billingAccountId: number,
    grants: Record<string, unknown>[]
  ): Promise<Record<string, unknown>[]> {
    const startedGrants = grants.filter(hasGrantStarted);
    return (await this.findIncludedCreditAccess(db, productCode, billingAccountId))
      ? startedGrants
      : startedGrants.filter((row) => !isSubscriptionIncludedGrant(row));
  }
}

function emptyUsageSummary() {
  return {
    account: null,
    grants: [],
    events: [],
    daily: [],
    balance: { granted: 0, used: 0, reserved: 0, remaining: 0 }
  };
}

function hasGrantStarted(row: Record<string, unknown>): boolean {
  const start = parseDateValue(row.period_start);
  return start === null || start.getTime() <= Date.now();
}

function isSubscriptionIncludedGrant(row: Record<string, unknown>): boolean {
  return String(row.grant_type) === 'monthly_subscription' && String(row.source_type) === 'subscription';
}

function nonNegativeNumber(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function parseDateValue(value: unknown): Date | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return value;
  if (typeof value === 'number') return new Date(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return new Date(Number(value));
  return new Date(String(value));
}

export const mapUsageRows = {
  toUsageMeter,
  toCreditGrant,
  toUsageEvent,
  toUsageOutbox,
  toDaily
};

interface UsageExportRow {
  outbox: Record<string, unknown>;
  event: Record<string, unknown>;
  claim: WorkLease;
}
