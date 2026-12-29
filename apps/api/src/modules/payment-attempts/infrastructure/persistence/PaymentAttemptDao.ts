import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { insertAndReturnId, stringifyJson } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import type { PaymentAttemptFilters, PaymentAttemptInput } from '../../application/PaymentAttemptDtos.js';

@injectable()
export class PaymentAttemptDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  list(filters: PaymentAttemptFilters = {}, limit = 500): Promise<Record<string, unknown>[]> {
    const query = this.db('billing_payment_attempts as attempt')
      .leftJoin('billing_accounts as account', 'account.id', 'attempt.billing_account_id')
      .select('attempt.*', 'account.external_account_id as external_account_id', 'account.email as account_email')
      .orderBy('attempt.updated_at', 'desc')
      .limit(limit);
    if (filters.billingAccountId !== undefined) query.where('attempt.billing_account_id', filters.billingAccountId);
    if (filters.externalAccountId) query.where('account.external_account_id', filters.externalAccountId);
    if (filters.productCode) query.where('attempt.product_code', filters.productCode);
    if (filters.planCode) query.where('attempt.plan_code', filters.planCode);
    if (filters.status) query.where('attempt.status', filters.status);
    if (filters.search) {
      const search = `%${filters.search}%`;
      query.andWhere((builder) => {
        builder
          .where('account.external_account_id', 'like', search)
          .orWhere('account.email', 'like', search)
          .orWhere('attempt.provider_invoice_id', 'like', search)
          .orWhere('attempt.provider_subscription_id', 'like', search);
      });
    }
    return query;
  }

  async upsert(input: PaymentAttemptInput): Promise<Record<string, unknown>> {
    const row = {
      billing_account_id: input.billingAccountId ?? null,
      product_code: input.productCode ?? null,
      plan_code: input.planCode ?? null,
      provider: input.provider,
      provider_invoice_id: input.providerInvoiceId ?? null,
      provider_payment_intent_id: input.providerPaymentIntentId ?? null,
      provider_subscription_id: input.providerSubscriptionId ?? null,
      status: input.status,
      amount_due: input.amountDue ?? null,
      amount_paid: input.amountPaid ?? null,
      currency: String(input.currency ?? 'usd').toLowerCase(),
      failure_reason: input.failureReason ?? null,
      attempted_at: input.attemptedAt ?? null,
      metadata_json: stringifyJson(input.metadata ?? {})
    };
    const existing = input.providerInvoiceId
      ? await this.db('billing_payment_attempts').where({ provider: input.provider, provider_invoice_id: input.providerInvoiceId }).first()
      : undefined;
    if (existing) {
      await this.db('billing_payment_attempts').where({ id: existing.id }).update({ ...row, updated_at: this.db.fn.now() });
      return this.db('billing_payment_attempts').where({ id: existing.id }).first() as Promise<Record<string, unknown>>;
    }
    const id = await insertAndReturnId(this.db, 'billing_payment_attempts', row);
    return this.db('billing_payment_attempts').where({ id }).first() as Promise<Record<string, unknown>>;
  }
}
