import { isDeepStrictEqual } from 'node:util';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { UsageDao } from '../../../usage/infrastructure/persistence/UsageDao.js';
import { PlanDao } from '../../../plans/infrastructure/persistence/PlanDao.js';
import { EntitlementGrantDao } from '../../../entitlement-grants/infrastructure/persistence/EntitlementGrantDao.js';
import { conflict } from '../../../../http/errors.js';
import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { insertAndReturnId, parseJson, stringifyJson } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import type { PurchaseCompleteInput, PurchaseLifecycleInput } from '../../application/PurchaseDtos.js';
import type { PurchaseListFilters } from '../../domain/PurchaseRepository.js';

@injectable()
export class PurchaseDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  listRecent(filters: PurchaseListFilters = {}, limit = 500): Promise<Record<string, unknown>[]> {
    const query = this.db('billing_purchases as purchase')
      .leftJoin('billing_plans as plan', function join() {
        this.on('plan.product_code', 'purchase.product_code').andOn('plan.plan_code', 'purchase.plan_code');
      })
      .leftJoin('billing_accounts as account', 'account.id', 'purchase.billing_account_id')
      .select(
        'purchase.*',
        'plan.display_name as plan_display_name',
        'plan.billing_interval as billing_interval',
        'account.external_account_id as external_account_id',
        'account.external_account_type as external_account_type',
        'account.email as account_email',
        'account.display_name as account_display_name'
      )
      .orderBy('purchase.updated_at', 'desc')
      .limit(limit);
    if (filters.billingAccountId !== undefined) {
      query.where('purchase.billing_account_id', filters.billingAccountId);
    }
    if (filters.externalAccountId) {
      query.where('account.external_account_id', filters.externalAccountId);
    }
    if (filters.search) {
      const search = `%${filters.search}%`;
      query.andWhere((builder) => {
        builder
          .where('account.external_account_id', 'like', search)
          .orWhere('account.email', 'like', search)
          .orWhere('account.display_name', 'like', search)
          .orWhere('purchase.plan_code', 'like', search);
      });
    }
    if (filters.productCode) {
      query.where('purchase.product_code', filters.productCode);
    }
    if (filters.planCode) {
      query.where('purchase.plan_code', filters.planCode);
    }
    if (filters.status) {
      query.where('purchase.status', filters.status);
    }
    return query;
  }

  findByProviderSession(provider: string, providerCheckoutSessionId: string, providerEnvironment?: string): Promise<Record<string, unknown> | undefined> {
    const query = this.db('billing_purchases').where({ provider, provider_checkout_session_id: providerCheckoutSessionId });
    if (providerEnvironment) query.andWhere({ provider_environment: providerEnvironment });
    return query.first();
  }

  findByProviderPayment(provider: string, input: { providerPaymentIntentId?: string | null | undefined; providerChargeId?: string | null | undefined }): Promise<Record<string, unknown> | undefined> {
    if (!input.providerPaymentIntentId && !input.providerChargeId) return Promise.resolve(undefined);
    const query = this.db('billing_purchases').where({ provider });
    query.andWhere((builder) => {
      if (input.providerPaymentIntentId) builder.orWhere('provider_payment_intent_id', input.providerPaymentIntentId);
      if (input.providerChargeId) builder.orWhere('provider_charge_id', input.providerChargeId);
    });
    return query.first();
  }

  findById(id: string | number): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_purchases as purchase')
      .leftJoin('billing_plans as plan', function join() {
        this.on('plan.product_code', 'purchase.product_code').andOn('plan.plan_code', 'purchase.plan_code');
      })
      .leftJoin('billing_accounts as account', 'account.id', 'purchase.billing_account_id')
      .select(
        'purchase.*',
        'plan.display_name as plan_display_name',
        'plan.billing_interval as billing_interval',
        'account.external_account_id as external_account_id',
        'account.external_account_type as external_account_type',
        'account.email as account_email',
        'account.display_name as account_display_name'
      )
      .where('purchase.id', id)
      .first();
  }

  async upsertCompleted(input: PurchaseCompleteInput): Promise<Record<string, unknown>> {
    const row = {
      billing_account_id: input.billingAccountId,
      product_code: input.productCode,
      plan_code: input.planCode,
      provider: input.provider,
      provider_environment: input.providerEnvironment ?? null,
      provider_checkout_session_id: input.providerCheckoutSessionId,
      provider_payment_intent_id: input.providerPaymentIntentId ?? null,
      provider_charge_id: input.providerChargeId ?? null,
      status: input.status,
      checkout_mode: 'payment',
      price_variant_code: input.priceVariantCode ?? 'default',
      amount: input.amount ?? null,
      currency: input.currency.toLowerCase(),
      metadata_json: stringifyJson(input.metadata ?? {})
    };
    const existing = await this.findByProviderSession(input.provider, input.providerCheckoutSessionId, input.providerEnvironment ?? undefined);
    if (existing) {
      if (Number(existing.billing_account_id) !== input.billingAccountId || existing.product_code !== input.productCode) {
        conflict('Purchase ownership does not match checkout.');
      }
      if (!['completed', 'pending', 'failed'].includes(String(existing.status))) return existing;
      const { metadata_json, ...fields } = row;
      const changed = Object.entries(fields).some(([key, value]) => existing[key] !== value);
      if (input.provider !== 'google_play' || changed || !isDeepStrictEqual(parseJson(existing.metadata_json, null), parseJson(metadata_json, null))) {
        await this.db('billing_purchases').where({ id: existing.id }).update({ ...row, updated_at: this.db.fn.now() });
      }
      return this.findById(existing.id as string | number) as Promise<Record<string, unknown>>;
    }
    const id = await insertAndReturnId(this.db, 'billing_purchases', row);
    return this.findById(id) as Promise<Record<string, unknown>>;
  }

  async applyLifecycleEvent(input: PurchaseLifecycleInput): Promise<Record<string, unknown> | undefined> {
    const candidate = await this.findByProviderPayment(input.provider, input);
    if (!candidate) return undefined;
    const normalizedStatus = input.status.toLowerCase();
    await this.db.transaction(async (trx) => {
      await new PurchaseDao(trx).lockAccount(Number(candidate.billing_account_id));
      const purchase = await new PurchaseDao(trx).findByProviderPayment(input.provider, input);
      if (!purchase) return;
      const eventRow = {
        purchase_id: purchase.id,
        provider: input.provider,
        provider_environment: input.providerEnvironment ?? null,
        provider_event_id: input.providerEventId ?? null,
        provider_object_id: input.providerObjectId,
        lifecycle_type: input.lifecycleType,
        event_type: input.eventType,
        status: normalizedStatus,
        amount: input.amount ?? null,
        currency: String(input.currency ?? purchase.currency ?? 'usd').toLowerCase(),
        metadata_json: stringifyJson(input.metadata ?? {})
      };
      const existing = await trx('billing_purchase_events')
        .where({ provider: input.provider, provider_object_id: input.providerObjectId, lifecycle_type: input.lifecycleType })
        .modify((query) => {
          if (input.providerEnvironment) query.andWhere({ provider_environment: input.providerEnvironment });
        })
        .first();
      if (existing) {
        await trx('billing_purchase_events').where({ id: existing.id }).update({ ...eventRow, updated_at: trx.fn.now() });
      } else {
        await trx('billing_purchase_events').insert(eventRow);
      }

      const refundRows = await trx('billing_purchase_events')
        .where({ purchase_id: purchase.id, lifecycle_type: 'refund' })
        .whereIn('status', ['succeeded', 'completed']);
      const disputeRows = await trx('billing_purchase_events')
        .where({ purchase_id: purchase.id, lifecycle_type: 'dispute' })
        .whereNotIn('status', ['won', 'warning_closed']);
      const refundedAmount = Math.max(Number(purchase.refunded_amount ?? 0), refundRows.reduce((sum, row) => sum + Number(row.amount ?? 0), 0));
      const disputedAmount = disputeRows.reduce((sum, row) => sum + Number(row.amount ?? 0), 0);
      const totalAmount = Number(purchase.amount ?? 0);
      let status = purchase.status;
      if (input.lifecycleType === 'dispute' && purchase.status !== 'refunded') {
        status = normalizedStatus === 'won' ? 'dispute_won' : normalizedStatus === 'lost' ? 'dispute_lost' : 'disputed';
      } else if (input.lifecycleType === 'refund' && ['completed', 'partially_refunded'].includes(String(purchase.status))) {
        status = refundedAmount <= 0
          ? purchase.status
          : totalAmount > 0 && refundedAmount >= totalAmount
            ? 'refunded'
            : 'partially_refunded';
      }
      await trx('billing_purchases').where({ id: purchase.id }).update({
        provider_charge_id: input.providerChargeId ?? purchase.provider_charge_id ?? null,
        status,
        refunded_amount: refundedAmount,
        disputed_amount: disputedAmount,
        refund_status: input.lifecycleType === 'refund' ? normalizedStatus : purchase.refund_status ?? null,
        dispute_status: input.lifecycleType === 'dispute' ? normalizedStatus : purchase.dispute_status ?? null,
        updated_at: trx.fn.now()
      });
      const updated = await new PurchaseDao(trx).findById(purchase.id as number);
      if (updated) await new PurchaseDao(trx).applyRefundPolicy(updated, Number(purchase.refunded_amount ?? 0));
    });
    return this.findById(candidate.id as string | number);
  }

  async lockAccount(accountId: number): Promise<void> {
    const query = this.db('billing_accounts').where({ id: accountId });
    if (!String(this.db.client.config.client).includes('sqlite')) query.forUpdate();
    const account = await query.first();
    if (!account || account.deleted_at) conflict('Billing account is unavailable.');
    await new WorkLeaseDao(this.db).assertExecutionAuthority();
  }

  private async applyRefundPolicy(purchase: Record<string, unknown>, previousRefund: number): Promise<void> {
    const plan = await new PlanDao(this.db).find(String(purchase.product_code), String(purchase.plan_code));
    const full = Number(purchase.amount) > 0 && Number(purchase.refunded_amount) >= Number(purchase.amount);
    if (full && plan?.purchase_entitlement_policy === 'revoke_on_full_refund') {
      const reason = 'Full refund processed by provider.';
      await new EntitlementGrantDao(this.db).revokeActiveForPurchase(Number(purchase.id), reason);
      // Only on the first transition to fully refunded. Never apply a new policy to
      // past refunds on replay. Native stores have their own revocation flows.
      if (purchase.provider === 'stripe' && previousRefund < Number(purchase.amount)) {
        await this.revokeStripeTopUp(purchase, reason);
      }
    }
  }

  private async revokeStripeTopUp(purchase: Record<string, unknown>, reason: string): Promise<void> {
    // Checkout can expose only the session ID until a charge becomes available.
    // Match the original grant's account, product, provider identity AND purchase.
    const sources = [purchase.provider_charge_id, purchase.provider_checkout_session_id]
      .filter(id => typeof id === 'string' && id.length > 0)
      .map(id => 'stripe:' + (purchase.provider_environment ?? 'default') + ':' + id);
    const grants = await this.db('billing_credit_grants')
      .where({
        product_code: purchase.product_code, billing_account_id: purchase.billing_account_id,
        source_provider: 'stripe', grant_type: 'purchased_topup', source_type: 'purchase', status: 'active'
      })
      .whereIn('source_id', sources)
      .select('id', 'source_id', 'metadata_json');
    for (const grant of grants) {
      const metadata = parseJson<Record<string, unknown>>(grant.metadata_json, {});
      if (String(metadata?.purchaseId) !== String(purchase.id)) continue;
      await new UsageDao(this.db).revokeUnspentBySource({
        productCode: String(purchase.product_code), billingAccountId: Number(purchase.billing_account_id),
        sourceProvider: 'stripe', sourceType: 'purchase', sourceId: grant.source_id, grantRowId: Number(grant.id), reason
      });
    }
  }

  async recordPaymentRisk(id: number, payment: { refundedAmount?: number | undefined; fullyRefunded?: boolean | undefined; disputed?: boolean | undefined }): Promise<void> {
    const purchase = await this.findById(id);
    if (!purchase) return;
    const refunded = Math.max(Number(purchase.refunded_amount ?? 0), payment.refundedAmount ?? 0);
    const status = !['completed', 'partially_refunded'].includes(String(purchase.status)) ? purchase.status
      : payment.disputed ? 'disputed'
      : payment.fullyRefunded || (Number(purchase.amount) > 0 && refunded >= Number(purchase.amount)) ? 'refunded'
      : refunded > 0 ? 'partially_refunded' : 'completed';
    if (purchase.provider !== 'google_play' || status !== purchase.status || refunded !== Number(purchase.refunded_amount ?? 0)) {
      await this.db('billing_purchases').where({ id }).update({
        status, refunded_amount: refunded, updated_at: this.db.fn.now()
      });
    }
    const updated = await this.findById(id);
    if (updated) await this.applyRefundPolicy(updated, Number(purchase.refunded_amount ?? 0));
  }
}
