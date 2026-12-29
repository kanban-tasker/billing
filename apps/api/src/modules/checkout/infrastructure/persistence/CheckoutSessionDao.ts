import type { CheckoutCreation, RecoverableCheckout } from '../../domain/CheckoutCreation.js';
import { configService } from '../../../../config.js';
import { JobDao } from '../../../jobs/infrastructure/persistence/JobDao.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { stringifyJson } from '../../../../db/knex.js';
import { conflict, notFound } from '../../../../http/errors.js';
import { TYPES } from '../../../../di/types.js';
import type {
  CheckoutSessionCreateInput,
  CheckoutSessionProviderUpdate
} from '../../domain/CheckoutSessionRepository.js';

@injectable()
export class CheckoutSessionDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  async findRecoverable(id: number): Promise<RecoverableCheckout | null> {
    const row = await this.findById(id);
    if (!row?.creation_json) return null;
    const creation = typeof row.creation_json === 'string' ? JSON.parse(row.creation_json) : row.creation_json;
    return {
      id: Number(row.id),
      identity: String(row.checkout_request_id),
      status: String(row.status),
      creation: creation as CheckoutCreation
    };
  }

  list(
    filters: {
      productCode?: string | undefined;
      status?: string | undefined;
      externalAccountId?: string | undefined;
      search?: string | undefined;
    } = {},
    limit = 500
  ): Promise<Record<string, unknown>[]> {
    const query = this.db('billing_checkout_sessions as session')
      .leftJoin('billing_accounts as account', 'account.id', 'session.billing_account_id')
      .select('session.*', 'account.external_account_id as external_account_id', 'account.email as account_email')
      .orderBy('session.updated_at', 'desc')
      .limit(limit);
    if (filters.productCode) query.where('session.product_code', filters.productCode);
    if (filters.status) query.where('session.status', filters.status);
    if (filters.externalAccountId) query.where('account.external_account_id', filters.externalAccountId);
    if (filters.search) {
      const search = `%${filters.search}%`;
      query.andWhere((builder) => {
        builder
          .where('account.external_account_id', 'like', search)
          .orWhere('session.provider_session_id', 'like', search)
          .orWhere('session.plan_code', 'like', search);
      });
    }
    return query;
  }

  findByIdempotencyKey(
    productCode: string,
    callerIdempotencyKey: string
  ): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_checkout_sessions')
      .where({ product_code: productCode, caller_idempotency_key: callerIdempotencyKey })
      .first();
  }

  findByProviderSession(provider: string, providerSessionId: string): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_checkout_sessions').where({ provider, provider_session_id: providerSessionId }).first();
  }

  async checkoutAccount(productCode: string, provider: string, providerSessionId: string): Promise<string> {
    const row = await this.db('billing_checkout_sessions as session')
      .join('billing_accounts as account', 'account.id', 'session.billing_account_id')
      .where({
        'session.product_code': productCode,
        'account.product_code': productCode,
        'session.provider': provider,
        'session.provider_session_id': providerSessionId
      })
      .whereNull('account.deleted_at')
      .whereNot('session.status', 'account_deleted')
      .select('account.external_account_id')
      .first();
    if (!row) notFound('Checkout session not found.');
    return String(row.external_account_id);
  }

  async create(input: CheckoutSessionCreateInput): Promise<Record<string, unknown>> {
    return this.db.transaction(async (transaction) => {
      const accountQuery = transaction('billing_accounts').where({
        id: input.billingAccountId,
        product_code: input.productCode
      });
      if (transaction.client.config.client === 'pg') accountQuery.forUpdate();
      const account = await accountQuery.first();
      if (
        !account ||
        account.deleted_at ||
        (input.creation && Number(account.lifecycle_generation) !== input.creation.accountGeneration)
      ) {
        conflict('The Billing account changed or was deleted.', 'billing_account_changed');
      }
      await new WorkLeaseDao(transaction).assertExecutionAuthority();
      const values = {
        checkout_request_id: input.checkoutRequestId,
        billing_account_id: input.billingAccountId,
        product_code: input.productCode,
        plan_code: input.planCode,
        provider: input.provider,
        price_variant_code: input.priceVariantCode,
        currency: input.currency,
        checkout_mode: input.checkoutMode,
        caller_idempotency_key: input.callerIdempotencyKey ?? null,
        request_hash: input.requestHash,
        provider_idempotency_key: input.providerIdempotencyKey,
        request_json: stringifyJson(input.request),
        creation_json: input.creation ? stringifyJson(input.creation) : null,
        status: 'pending'
      };
      await transaction('billing_checkout_sessions')
        .insert(values)
        .onConflict(['product_code', 'caller_idempotency_key'])
        .ignore();
      const identity = input.callerIdempotencyKey
        ? { product_code: input.productCode, caller_idempotency_key: input.callerIdempotencyKey }
        : { checkout_request_id: input.checkoutRequestId };
      const row = await transaction('billing_checkout_sessions').where(identity).first();
      if (!row || row.request_hash !== input.requestHash || Number(row.billing_account_id) !== input.billingAccountId) {
        conflict('This checkout idempotency key was already used with different checkout parameters.');
      }
      if (input.creation && row.creation_json && row.status === 'pending') {
        await new JobDao(transaction).enqueue(configService.getString('jobs.queue.name'), {
          jobId: `checkout-recovery:${row.checkout_request_id}`,
          jobType: 'checkout.create.recover',
          payload: { checkoutId: Number(row.id) },
          runAfter: new Date((await new WorkLeaseDao(transaction).now()).getTime() + 5000)
        });
      }
      return row;
    });
  }

  findById(id: string | number): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_checkout_sessions').where({ id }).first();
  }

  async markCreated(id: number, input: CheckoutSessionProviderUpdate): Promise<Record<string, unknown>> {
    return this.db.transaction(async (transaction) => {
      const initial = await transaction('billing_checkout_sessions').where({ id }).first();
      if (!initial) notFound('Checkout session not found.');
      const accountQuery = transaction('billing_accounts').where({ id: initial.billing_account_id });
      if (transaction.client.config.client === 'pg') accountQuery.forUpdate();
      const account = await accountQuery.first();
      if (!account || account.deleted_at) conflict('The Billing account was deleted.', 'billing_account_changed');
      await new WorkLeaseDao(transaction).assertExecutionAuthority();
      await transaction('billing_checkout_sessions')
        .where({ id })
        .whereIn('status', ['pending', 'created'])
        .update({
          provider_session_id: input.providerSessionId,
          checkout_url: input.checkoutUrl,
          expires_at: input.expiresAt ?? null,
          status: 'created',
          updated_at: transaction.fn.now()
        });
      const current = await transaction('billing_checkout_sessions').where({ id }).first();
      if (current.status === 'account_deleted') conflict('The Billing account changed.', 'billing_account_changed');
      return current;
    });
  }

  async markCompleted(id: number): Promise<Record<string, unknown>> {
    await this.db('billing_checkout_sessions').where({ id }).update({
      status: 'completed',
      last_checked_at: this.db.fn.now(),
      updated_at: this.db.fn.now()
    });
    return this.findById(id) as Promise<Record<string, unknown>>;
  }

  async markFailed(id: number, error: unknown): Promise<void> {
    await this.db('billing_checkout_sessions').where({ id, status: 'pending' }).update({
      status: 'failed',
      updated_at: this.db.fn.now()
    });
    void error;
  }

  async markExpired(id: number): Promise<Record<string, unknown>> {
    await this.db('billing_checkout_sessions').where({ id }).whereIn('status', ['pending', 'created']).update({
      status: 'expired',
      expired_at: this.db.fn.now(),
      last_checked_at: this.db.fn.now(),
      updated_at: this.db.fn.now()
    });
    return this.findById(id) as Promise<Record<string, unknown>>;
  }

  async markExpiredCandidates(now: Date): Promise<number> {
    return this.db('billing_checkout_sessions')
      .whereIn('status', ['pending', 'created'])
      .whereNotNull('expires_at')
      .where('expires_at', '<=', now)
      .update({
        status: 'expired',
        expired_at: now,
        last_checked_at: now,
        updated_at: this.db.fn.now()
      });
  }
}
