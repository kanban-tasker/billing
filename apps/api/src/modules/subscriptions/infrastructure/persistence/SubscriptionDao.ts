import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { periodOpen } from './SubscriptionPeriod.js';
import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { parseJson, stringifyJson } from '../../../../db/knex.js';
import type { ProviderSubscriptionUpsertInput } from '../../application/SubscriptionDtos.js';
import type {
  ProviderSubscriptionLifecycleInput,
  ProviderSubscriptionLifecycleResult,
  SubscriptionListFilters
} from '../../domain/SubscriptionRepository.js';
import {
  ConflictingActiveSubscriptionError,
  ProviderSubscriptionEnvironmentConflictError
} from '../../domain/SubscriptionRepository.js';

export type PersistSubscriptionActivation = (
  transaction: Knex.Transaction
) => Promise<{ eventId: string; created: boolean } | null>;

@injectable()
export class SubscriptionDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  listRecent(filters: SubscriptionListFilters = {}, limit = 500): Promise<Record<string, unknown>[]> {
    const query = this.db('billing_subscriptions as subscription')
      .leftJoin('billing_plans as plan', function join() {
        this.on('plan.product_code', 'subscription.product_code').andOn('plan.plan_code', 'subscription.plan_code');
      })
      .leftJoin('billing_accounts as account', 'account.id', 'subscription.billing_account_id')
      .select(
        'subscription.*',
        'plan.display_name as plan_display_name',
        'plan.billing_interval as billing_interval',
        'account.external_account_id as external_account_id',
        'account.external_account_type as external_account_type',
        'account.email as account_email',
        'account.display_name as account_display_name'
      )
      .orderBy('subscription.updated_at', 'desc')
      .limit(limit);
    if (filters.billingAccountId !== undefined) {
      query.where('subscription.billing_account_id', filters.billingAccountId);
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
          .orWhere('subscription.plan_code', 'like', search);
      });
    }
    if (filters.productCode) {
      query.where('subscription.product_code', filters.productCode);
    }
    if (filters.planCode) {
      query.where('subscription.plan_code', filters.planCode);
    }
    if (filters.status) {
      query.where('subscription.status', filters.status);
    }
    return query;
  }

  findByProvider(provider: string, providerSubscriptionId: string, providerEnvironment?: string): Promise<Record<string, unknown> | undefined> {
    const query = this.db('billing_subscriptions').where({ provider, provider_subscription_id: providerSubscriptionId });
    if (providerEnvironment) query.andWhere({ provider_environment: providerEnvironment });
    return query.first();
  }

  findById(id: string | number): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_subscriptions as subscription')
      .leftJoin('billing_accounts as account', 'account.id', 'subscription.billing_account_id')
      .select('subscription.*', 'account.external_account_id as external_account_id', 'account.email as account_email')
      .where('subscription.id', id)
      .first();
  }

  findActiveForAccount(productCode: string, accountId: string): Promise<Record<string, unknown> | undefined> {
    const db = this.db;
    return this.db('billing_accounts as account')
      .leftJoin('billing_subscriptions as subscription', function join() {
        this.on('subscription.billing_account_id', 'account.id')
          .andOn('subscription.product_code', 'account.product_code')
          .andOnIn('subscription.status', ['active', 'trialing'])
          .andOn(periodOpen(db, 'subscription.current_period_end', new Date()));
      })
      .where('account.product_code', productCode)
      .where('account.external_account_id', accountId)
      .select(
        'account.*',
        'subscription.plan_code',
        'subscription.status',
        'subscription.provider',
        'subscription.current_period_end',
        'subscription.cancel_at_period_end',
        'subscription.metadata_json'
      )
      .whereNull('account.deleted_at')
      .orderByRaw("case when subscription.status = 'active' then 0 else 1 end")
      .orderBy('subscription.updated_at', 'desc')
      .orderBy('subscription.id', 'desc')
      .first();
  }

  findStatusForAccount(productCode: string, accountId: string): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_accounts as account')
      .leftJoin('billing_subscriptions as subscription', function join() {
        this.on('subscription.billing_account_id', 'account.id')
          .andOn('subscription.product_code', 'account.product_code');
      })
      .where('account.product_code', productCode)
      .where('account.external_account_id', accountId)
      .select(
        'account.*',
        'subscription.plan_code',
        'subscription.status',
        'subscription.provider',
        'subscription.current_period_end',
        'subscription.cancel_at_period_end',
        'subscription.metadata_json'
      )
      // Select a live provider period before the legacy status/recency order.
      // Keep historical rows so a lapsed account still reports its last status.
      .orderByRaw("case when subscription.status in ('active', 'trialing') and ? then 0 else 1 end",
        [periodOpen(this.db, 'subscription.current_period_end', new Date())])
      .orderByRaw("case when subscription.status = 'active' then 0 else 1 end")
      .orderBy('subscription.updated_at', 'desc')
      .orderBy('subscription.id', 'desc')
      .first();
  }

  listForAccount(productCode: string, accountId: string): Promise<Record<string, unknown>[]> {
    return this.db('billing_accounts as account')
      .innerJoin('billing_subscriptions as subscription', 'subscription.billing_account_id', 'account.id')
      .where('account.product_code', productCode)
      .where('account.external_account_id', accountId)
      .select('subscription.*', 'account.external_account_id', 'account.deleted_at')
      .orderBy('subscription.updated_at', 'desc');
  }

  async cancelActiveForAccount(productCode: string, accountId: string): Promise<Record<string, unknown>[]> {
    return this.db.transaction(async transaction => {
      const accountQuery = transaction('billing_accounts').where({ product_code: productCode, external_account_id: accountId });
      if (!isSqlite(transaction)) accountQuery.forUpdate();
      const account = await accountQuery.first();
      if (!account) return [];
      await new WorkLeaseDao(transaction).assertExecutionAuthority();
      const rows = await transaction('billing_subscriptions')
        .where({ billing_account_id: account.id, product_code: productCode })
        .whereIn('status', ['active', 'trialing', 'past_due', 'unpaid']);
      if (!rows.length) return [];
      const ids = rows.map(row => Number(row.id));
      await transaction('billing_subscriptions').whereIn('id', ids).update({
        status: 'canceled', cancel_at_period_end: false,
        current_period_end: transaction.fn.now(), updated_at: transaction.fn.now()
      });
      return transaction('billing_subscriptions').whereIn('id', ids);
    });
  }

  async applyLifecycleTransition(
    input: ProviderSubscriptionLifecycleInput,
    persistActivation?: PersistSubscriptionActivation
  ): Promise<ProviderSubscriptionLifecycleResult> {
    return this.db.transaction(async (transaction) => {
      const accountQuery = transaction('billing_accounts').where({ id: input.subscription.billingAccountId });
      if (!isSqlite(transaction)) accountQuery.forUpdate();
      const account = await accountQuery.first();
      await new WorkLeaseDao(transaction).assertExecutionAuthority();
      if (!account) {
        throw new Error(
          `Provider subscription ${input.subscription.provider}/${input.subscription.providerSubscriptionId} references a missing Billing account.`
        );
      }

      const chainQuery = transaction('billing_subscriptions')
        .where({
          provider: input.subscription.provider,
          provider_subscription_id: input.subscription.providerSubscriptionId
        });
      if (input.subscription.provider === 'apple' && !isSqlite(transaction)) chainQuery.forUpdate();
      const existing = await chainQuery.first();
      if (input.subscription.provider === 'apple' && existing && Number(existing.billing_account_id) !== input.subscription.billingAccountId)
        throw new ConflictingActiveSubscriptionError('Apple subscription owner changed during verification.');
      const providerEnvironment = resolveProviderEnvironment(
        input.subscription.provider,
        existing?.provider_environment,
        input.subscription.providerEnvironment
      );
      const previousStatus = existing ? String(existing.status) : null;
      const previousEntitled = isEntitledSubscriptionStatus(previousStatus);
      if (existing && !input.subscription.authoritative && isStaleLifecycleInput(existing, input.subscription)) {
        return {
          status: previousStatus ?? input.subscription.status,
          subscriptionEntitled: previousEntitled,
          stale: true,
          activated: false,
          activationEventId: null
        };
      }

      const deletedAccount = Boolean(account.deleted_at);
      const effectiveStatus = deletedAccount ? 'canceled' : input.subscription.status;
      await this.assertSubscriptionOwnership(transaction, input, effectiveStatus);
      if (isEntitledSubscriptionStatus(effectiveStatus)) {
        await this.retireReplacedSubscription(transaction, input);
      }
      const metadata = isObject(input.subscription.metadata) ? input.subscription.metadata : {};
      // A restore proves the transaction, but cannot establish automatic renewal.
      const preserved = !deletedAccount && existing
        ? retainedAppleRenewal(existing, input.subscription, metadata)
        : undefined;
      const row = {
        billing_account_id: input.subscription.billingAccountId,
        product_code: input.subscription.productCode,
        plan_code: input.subscription.planCode,
        provider: input.subscription.provider,
        provider_environment: providerEnvironment,
        provider_subscription_id: input.subscription.providerSubscriptionId,
        status: effectiveStatus,
        current_period_start: input.subscription.currentPeriodStart ?? null,
        current_period_end: deletedAccount ? transaction.fn.now() : input.subscription.currentPeriodEnd ?? null,
        cancel_at_period_end: deletedAccount ? false : preserved?.cancelAtPeriodEnd ?? input.subscription.cancelAtPeriodEnd ?? false,
        raw_provider_status: input.subscription.rawProviderStatus ?? input.subscription.status,
        metadata_json: stringifyJson({
          ...metadata,
          ...preserved?.metadata,
          ...(input.subscription.currentPeriodKey
            ? { currentPeriodKey: input.subscription.currentPeriodKey }
            : {}),
          sourceTransactionId: input.sourceTransactionId,
          ...(deletedAccount ? { deletedAccountEventSuppressed: true } : {})
        })
      };
      if (existing) {
        await transaction('billing_subscriptions')
          .where({ id: existing.id })
          .update({ ...row, updated_at: transaction.fn.now() });
      } else {
        await transaction('billing_subscriptions').insert(row);
      }

      const subscriptionEntitled = isEntitledSubscriptionStatus(effectiveStatus);
      const activated = !previousEntitled && subscriptionEntitled && !deletedAccount;
      const activation = activated && persistActivation ? await persistActivation(transaction) : null;
      return {
        status: effectiveStatus,
        subscriptionEntitled,
        stale: false,
        activated,
        activationEventId: activation?.eventId ?? null,
        ...(preserved ? { renewalIgnored: true } : {})
      };
    });
  }

  private async assertSubscriptionOwnership(
    transaction: Knex.Transaction,
    input: ProviderSubscriptionLifecycleInput,
    effectiveStatus: string
  ): Promise<void> {
    if (!isEntitledSubscriptionStatus(effectiveStatus)) return;
    const conflicts = await transaction('billing_subscriptions')
      .where({ billing_account_id: input.subscription.billingAccountId })
      .whereIn('status', ['active', 'trialing'])
      .andWhere(periodOpen(transaction, 'current_period_end', new Date(), true))
      .whereNot((current) => {
        current.where({
          provider: input.subscription.provider,
          provider_subscription_id: input.subscription.providerSubscriptionId
        });
      })
      .modify((query) => {
        if (input.subscription.replacesProviderSubscriptionId) {
          query.whereNot((replaced) => {
            replaced.where({
              provider: input.subscription.provider,
              provider_subscription_id: input.subscription.replacesProviderSubscriptionId
            });
          });
        }
      })
      .first();
    if (conflicts) {
      throw new ConflictingActiveSubscriptionError('A different active subscription already owns this Billing account.');
    }
  }

  private async retireReplacedSubscription(
    transaction: Knex.Transaction,
    input: ProviderSubscriptionLifecycleInput
  ): Promise<void> {
    const replacedId = input.subscription.replacesProviderSubscriptionId;
    if (!replacedId || replacedId === input.subscription.providerSubscriptionId) return;
    const replaced = await transaction('billing_subscriptions').where({
      provider: input.subscription.provider,
      provider_subscription_id: replacedId
    }).first();
    if (!replaced) return;
    if (Number(replaced.billing_account_id) !== input.subscription.billingAccountId) {
      throw new ConflictingActiveSubscriptionError('A replacement subscription cannot cross Billing accounts.');
    }
    await transaction('billing_subscriptions').where({ id: replaced.id }).update({
      status: 'canceled',
      current_period_end: transaction.fn.now(),
      cancel_at_period_end: false,
      raw_provider_status: 'REPLACED',
      updated_at: transaction.fn.now()
    });
  }
}

function resolveProviderEnvironment(
  provider: string,
  storedValue: unknown,
  incomingValue: ProviderSubscriptionUpsertInput['providerEnvironment']
): ProviderSubscriptionUpsertInput['providerEnvironment'] {
  if (storedValue !== null && storedValue !== undefined && storedValue !== '' && !isProviderEnvironment(storedValue)) {
    throw new Error('Stored provider subscription environment is invalid.');
  }
  const storedEnvironment = isProviderEnvironment(storedValue) ? storedValue : null;
  const incomingEnvironment = normalizeIncomingProviderEnvironment(provider, incomingValue);

  if (storedEnvironment && incomingEnvironment && storedEnvironment !== incomingEnvironment) {
    throw new ProviderSubscriptionEnvironmentConflictError(provider, storedEnvironment, incomingEnvironment);
  }

  return incomingEnvironment ?? storedEnvironment;
}

function normalizeIncomingProviderEnvironment(
  provider: string,
  incomingValue: ProviderSubscriptionUpsertInput['providerEnvironment']
): ProviderSubscriptionUpsertInput['providerEnvironment'] {
  if (provider !== 'stripe' && provider !== 'paypal') {
    return incomingValue ?? null;
  }
  if (incomingValue && incomingValue !== 'default') {
    throw new ProviderSubscriptionEnvironmentConflictError(provider, 'default', incomingValue);
  }
  return 'default';
}

function isProviderEnvironment(
  value: unknown
): value is Exclude<ProviderSubscriptionUpsertInput['providerEnvironment'], null | undefined> {
  return value === 'default' || value === 'production' || value === 'sandbox' || value === 'test';
}

function isEntitledSubscriptionStatus(status: string | null): boolean {
  return status === 'active' || status === 'trialing';
}

function isStaleLifecycleInput(
  existing: Record<string, unknown>,
  incoming: ProviderSubscriptionUpsertInput
): boolean {
  // Stripe deletion is terminal for this exact subscription ID. A delayed
  // snapshot can still have the same or a later period end after a shortened
  // term. Scheduling (or undoing) a cancellation keeps the status active.
  if (incoming.provider === 'stripe') {
    if (existing.status === 'canceled' && incoming.status !== 'canceled') return true;
    if (existing.status !== 'canceled' && incoming.status === 'canceled') return false;
  }

  const existingEnd = nullableDate(existing.current_period_end);
  const incomingEnd = incoming.currentPeriodEnd ?? null;
  if (existingEnd && incomingEnd && incomingEnd.getTime() < existingEnd.getTime()) return true;

  const existingStart = nullableDate(existing.current_period_start);
  const incomingStart = incoming.currentPeriodStart ?? null;
  return Boolean(
    existingEnd && incomingEnd && incomingEnd.getTime() === existingEnd.getTime() &&
    existingStart && incomingStart && incomingStart.getTime() < existingStart.getTime()
  );
}

function retainedAppleRenewal(
  existing: Record<string, unknown>,
  incoming: ProviderSubscriptionUpsertInput,
  metadata: Record<string, unknown>
) {
  // The caller has already locked and matched provider, subscription ID and owner.
  if (incoming.provider !== 'apple' || incoming.status !== 'active' || existing.status !== 'active' ||
      existing.product_code !== incoming.productCode || existing.provider_environment !== incoming.providerEnvironment ||
      !incoming.currentPeriodStart || !incoming.currentPeriodEnd ||
      nullableDate(existing.current_period_start)?.getTime() !== incoming.currentPeriodStart.getTime() ||
      nullableDate(existing.current_period_end)?.getTime() !== incoming.currentPeriodEnd.getTime()) return;

  const stored = parseJson<unknown>(existing.metadata_json, null);
  if (!isObject(stored) || !isObject(stored.renewalInfo)) return;
  const prior = stored.renewalInfo;
  const next = metadata.renewalInfo;
  if (isObject(next) && (next.autoRenewStatus === 0 || next.autoRenewStatus === 1)) {
    if (typeof prior.signedDate !== 'number' ||
        (typeof next.signedDate === 'number' && next.signedDate > prior.signedDate)) return;
    // Allow an identical retry to repair an interrupted event publication.
    if (next.signedDate === prior.signedDate && next.autoRenewStatus === prior.autoRenewStatus &&
        next.autoRenewProductId === prior.autoRenewProductId) return;
  }

  return {
    cancelAtPeriodEnd: Boolean(existing.cancel_at_period_end),
    metadata: {
      renewalInfo: prior,
      pendingPlanCode: stored.pendingPlanCode ?? null,
      pendingProductId: stored.pendingProductId ?? null,
      pendingEffectiveDate: stored.pendingEffectiveDate ?? null
    }
  };
}

function nullableDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date
    ? value
    : typeof value === 'number'
      ? new Date(value)
      : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function isSqlite(executor: Knex | Knex.Transaction): boolean {
  return String(executor.client.config.client).toLowerCase().includes('sqlite');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
