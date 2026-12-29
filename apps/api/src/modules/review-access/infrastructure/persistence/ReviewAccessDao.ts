import { toIso } from '../../../shared/mappers.js';
import { conflict } from '../../../../http/errors.js';
import { AppleRenewalPending } from '../../../apple/application/AppleRenewalPending.js';
import { missedTestReasonPrefix } from '../../../apple/infrastructure/persistence/ApplePeriodTestPermission.js';
import { JobDao } from '../../../jobs/infrastructure/persistence/JobDao.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { UsageDao } from '../../../usage/infrastructure/persistence/UsageDao.js';
import { configService } from '../../../../config.js';
import { randomUUID } from 'node:crypto';
import type { AccountDeletionClaim } from '../../../accounts/domain/AccountDeletionRepository.js';
import { AccountDeletionLeaseDao } from '../../../accounts/infrastructure/persistence/AccountDeletionLeaseDao.js';
import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { insertAndReturnId } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import type {
  CreatePlanAccessGrantInput,
  CreateTestPurchaseAuthorizationInput,
  FinalizeTestPurchaseConsumptionInput,
  TestPurchaseAuthorizationRequest,
  TestPurchaseConsumptionFinalizationResult,
  TestPurchaseAuthorizationResult
} from '../../application/ReviewAccessDtos.js';

@injectable()
export class ReviewAccessDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  listPlanAccessGrants(productCode: string, billingAccountId?: number): Promise<Record<string, unknown>[]> {
    const query = this.db('billing_plan_access_grants')
      .where({ product_code: productCode })
      .orderBy('created_at', 'desc');
    if (billingAccountId !== undefined) query.andWhere({ billing_account_id: billingAccountId });
    return query;
  }

  listUnexpiredPlanAccessGrants(
    productCode: string,
    billingAccountId: number,
    now: Date
  ): Promise<Record<string, unknown>[]> {
    return this.db('billing_plan_access_grants')
      .where({ product_code: productCode, billing_account_id: billingAccountId, status: 'active' })
      .andWhere('expires_at', '>', now)
      .orderBy('expires_at', 'desc');
  }

  findPlanAccessGrant(id: number): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_plan_access_grants').where({ id }).first();
  }

  async expireDuePlanAccessGrants(now: Date): Promise<Record<string, unknown>[]> {
    const due = await this.db('billing_plan_access_grants')
      .where({ status: 'active' })
      .andWhere('expires_at', '<=', now)
      .orderBy('id')
      .limit(250);
    const expired: Record<string, unknown>[] = [];

    for (const candidate of due) {
      const row = await this.expireGrant(candidate, now);
      if (row) expired.push(row);
    }

    return expired;
  }

  private expireGrant(candidate: Record<string, unknown>, now: Date): Promise<Record<string, unknown> | undefined> {
    return this.db.transaction(async (transaction) => {
      const account = transaction('billing_accounts').where({ id: candidate.billing_account_id });
      if (transaction.client.config.client === 'pg') account.forUpdate();
      if (!(await account.first())) return undefined;
      await new WorkLeaseDao(transaction).assertExecutionAuthority();

      const changed = await transaction('billing_plan_access_grants')
        .where({ id: candidate.id, status: 'active' })
        .andWhere('expires_at', '<=', now)
        .update({
          status: 'expired',
          version: transaction.raw('version + 1'),
          updated_at: transaction.fn.now()
        });
      if (changed !== 1) return undefined;

      const grant = await transaction('billing_plan_access_grants').where({ id: candidate.id }).first();
      await new UsageDao(transaction).revokeUnspentBySource({
        productCode: String(grant.product_code),
        billingAccountId: Number(grant.billing_account_id),
        sourceProvider: 'admin',
        sourceType: 'plan_access_grant',
        sourceId: String(grant.id),
        reason: 'grant_expired'
      });
      await new JobDao(transaction).enqueue(configService.getString('jobs.queue.name'), {
        jobType: 'review-access.finalize-expiry',
        jobId: `review-access.expired:${grant.id}:${grant.version}`,
        payload: { grantId: Number(grant.id) }
      });
      return grant;
    });
  }

  async createPlanAccessGrant(
    input: CreatePlanAccessGrantInput & { billingAccountId: number; createdBySubject: string }
  ): Promise<Record<string, unknown>> {
    return this.db.transaction(async (transaction) => {
      await this.lockAccount(transaction, input.billingAccountId, input.productCode);
      const values = {
        billing_account_id: input.billingAccountId,
        product_code: input.productCode,
        plan_code: input.planCode,
        grant_type: input.grantType,
        store_context: input.storeContext ?? null,
        status: 'active',
        starts_at: input.startsAt,
        expires_at: input.expiresAt,
        reason_code: input.reasonCode,
        safe_note: input.safeNote ?? null,
        idempotency_key: input.idempotencyKey,
        version: 1,
        created_by_subject: input.createdBySubject
      };
      await transaction('billing_plan_access_grants')
        .insert(values)
        .onConflict(['product_code', 'idempotency_key'])
        .ignore();
      const row = await transaction('billing_plan_access_grants')
        .where({ product_code: input.productCode, idempotency_key: input.idempotencyKey })
        .first();
      if (
        Number(row.billing_account_id) !== input.billingAccountId ||
        row.plan_code !== input.planCode ||
        row.grant_type !== input.grantType ||
        new Date(row.starts_at).getTime() !== input.startsAt.getTime() ||
        new Date(row.expires_at).getTime() !== input.expiresAt.getTime()
      ) {
        conflict('This plan-access idempotency key was used with different grant parameters.');
      }
      return row;
    });
  }

  async revokePlanAccessGrant(input: {
    id: number;
    expectedVersion: number;
    actorSubject: string;
    reasonCode: string;
  }): Promise<Record<string, unknown> | undefined> {
    return this.revokePlanAccessGrantCore(input);
  }

  async revokePlanAccessGrantForDeletion(
    claim: AccountDeletionClaim,
    id: number,
    expectedVersion: number
  ): Promise<Record<string, unknown> | undefined> {
    return this.revokePlanAccessGrantCore({ id, expectedVersion, actorSubject: 'account-deletion', reasonCode: 'account_deleted' }, claim);
  }

  async revokePlanAccessGrantForProviderRefund(input: {
    id: number;
    expectedVersion: number;
    actorSubject: string;
    reasonCode: string;
  }): Promise<Record<string, unknown> | undefined> {
    // Verified negative effects must survive deletion admission. Granting access
    // and ordinary administrative edits retain their live-account requirement.
    return this.revokePlanAccessGrantCore(input, undefined, true);
  }

  private async revokePlanAccessGrantCore(
    input: {
      id: number;
      expectedVersion: number;
      actorSubject: string;
      reasonCode: string;
    },
    deletion?: AccountDeletionClaim,
    allowDeletedRecipient = false
  ): Promise<Record<string, unknown> | undefined> {
    const initial = await this.findPlanAccessGrant(input.id);
    if (!initial) return undefined;

    return this.db.transaction(async (transaction) => {
      if (deletion) {
        if (Number(initial.billing_account_id) !== deletion.billingAccountId || initial.product_code !== deletion.productCode ||
          !await new AccountDeletionLeaseDao(transaction).lock(deletion))
          return undefined;
      } else {
        await this.lockAccount(transaction, Number(initial.billing_account_id), undefined, allowDeletedRecipient);
      }

      const changed = await transaction('billing_plan_access_grants')
        .where({
          id: input.id,
          billing_account_id: initial.billing_account_id,
          version: input.expectedVersion,
          status: 'active'
        })
        .update({
          status: 'revoked',
          revoked_at: transaction.fn.now(),
          revoked_by_subject: input.actorSubject,
          revocation_reason_code: input.reasonCode,
          version: input.expectedVersion + 1,
          updated_at: transaction.fn.now()
        });

      if (!changed) return undefined;
      const grant = await transaction('billing_plan_access_grants').where({ id: input.id }).first();
      await new UsageDao(transaction).revokeUnspentBySource({
        productCode: String(grant.product_code),
        billingAccountId: Number(grant.billing_account_id),
        sourceProvider: 'admin',
        sourceType: 'plan_access_grant',
        sourceId: String(grant.id),
        reason: input.reasonCode
      });
      await new JobDao(transaction).enqueue(configService.getString('jobs.queue.name'), {
        jobId: `review-access.revoked:${grant.id}:${grant.version}`,
        jobType: 'review-access.finalize-revocation',
        payload: { grantId: Number(grant.id) }
      });

      if (deletion)
        await new AccountDeletionLeaseDao(transaction).checkpoint(deletion);

      return grant;
    });
  }

  private async lockAccount(transaction: Knex.Transaction, id: number, productCode?: string, allowDeleted = false): Promise<void> {
    const query = transaction('billing_accounts').where({ id });
    if (transaction.client.config.client === 'pg') query.forUpdate();
    const account = await query.first();
    if (!account || (!allowDeleted && account.deleted_at) || (productCode && account.product_code !== productCode)) {
      conflict('Billing account is unavailable.');
    }
    await new WorkLeaseDao(transaction).assertExecutionAuthority();
  }

  listTestPurchaseAuthorizations(productCode: string, billingAccountId?: number): Promise<Record<string, unknown>[]> {
    const query = this.db('billing_test_purchase_authorizations as authorization')
      .leftJoin('billing_test_purchase_consumptions as consumption', 'consumption.authorization_id', 'authorization.id')
      .where('authorization.product_code', productCode)
      .groupBy('authorization.id')
      .select('authorization.*')
      .countDistinct({ consumed_distinct_transactions: 'consumption.provider_transaction_key' })
      .orderBy('authorization.created_at', 'desc');
    if (billingAccountId !== undefined) query.andWhere('authorization.billing_account_id', billingAccountId);
    return query;
  }

  async createTestPurchaseAuthorization(
    input: CreateTestPurchaseAuthorizationInput & { billingAccountId: number; createdBySubject: string }
  ): Promise<Record<string, unknown>> {
    return this.db.transaction(async (transaction) => {
      await this.lockAccount(transaction, input.billingAccountId, input.productCode);

      return new ReviewAccessDao(transaction).insertTestPurchaseAuthorization(input);
    });
  }

  private async insertTestPurchaseAuthorization(
    input: CreateTestPurchaseAuthorizationInput & { billingAccountId: number; createdBySubject: string }
  ): Promise<Record<string, unknown>> {
    const existing = await this.db('billing_test_purchase_authorizations')
      .where({ product_code: input.productCode, idempotency_key: input.idempotencyKey })
      .first();

    if (existing) {
      if (Number(existing.billing_account_id) !== input.billingAccountId)
        conflict('Test authorization identity belongs to another account.');

      return this.withConsumptionCount(existing);
    }

    const id = await insertAndReturnId(this.db, 'billing_test_purchase_authorizations', {
      billing_account_id: input.billingAccountId,
      product_code: input.productCode,
      provider: input.provider,
      provider_environment: input.providerEnvironment,
      provider_product_id: input.providerProductId,
      purchase_kind: input.purchaseKind,
      valid_from: input.validFrom,
      expires_at: input.expiresAt,
      status: 'active',
      max_distinct_transactions: input.maxDistinctTransactions,
      batch_id: input.batchId,
      reason_code: input.reasonCode,
      idempotency_key: input.idempotencyKey,
      version: 1,
      created_by_subject: input.createdBySubject
    });
    return this.withConsumptionCount(await this.requireRow('billing_test_purchase_authorizations', id));
  }

  async revokeTestPurchaseAuthorization(input: {
    id: number;
    expectedVersion: number;
    actorSubject: string;
    reasonCode: string;
  }): Promise<Record<string, unknown> | undefined> {
    const changed = await this.db('billing_test_purchase_authorizations')
      .where({ id: input.id, version: input.expectedVersion, status: 'active' })
      .update({
        status: 'revoked',
        revoked_at: this.db.fn.now(),
        revoked_by_subject: input.actorSubject,
        revocation_reason_code: input.reasonCode,
        version: input.expectedVersion + 1,
        updated_at: this.db.fn.now()
      });
    if (!changed) return undefined;
    return this.withConsumptionCount(await this.requireRow('billing_test_purchase_authorizations', input.id));
  }

  async authorizeAndRecordTestPurchase(
    input: TestPurchaseAuthorizationRequest
  ): Promise<TestPurchaseAuthorizationResult> {
    return this.db.transaction(async (transaction) => {
      if (!await this.lockTestPurchaseAccount(transaction,input.billingAccountId))
        return {authorized:false,authorizationId:null,consumptionId:null,expiresAt:null,alreadyConsumed:false};
      const now = new Date();
      const claims = transaction('billing_test_purchase_consumptions as c')
        .leftJoin('billing_test_purchase_authorizations as a', 'a.id', 'c.authorization_id')
        .modify(query => {
          if (input.provider === 'apple' && input.providerEnvironment === 'sandbox' && input.purchaseKind === 'subscription')
            query.whereRaw('substr(??, 1, ?) <> ?', ['a.reason_code', missedTestReasonPrefix.length, missedTestReasonPrefix]);
        })
        .where({ 'c.provider': input.provider, 'c.provider_environment': input.providerEnvironment })
        .select('c.*', 'a.expires_at as authorization_expires_at', 'a.product_code as authorization_product_code',
          'a.status as authorization_status');
      const prior = await claims.clone().where('c.provider_transaction_key', input.providerTransactionKey).first();
      let replacement: { key: string; afterAuthorizationId: number } | undefined;
      const period = input.appleSandboxPeriod;
      const earlyRenewal = period?.renewal && period.start > now.getTime() &&
        input.provider === 'apple' && input.providerEnvironment === 'sandbox' && input.purchaseKind === 'subscription';
      if (earlyRenewal && !prior) return deniedConsumption();
      if (prior) {
        if (!period || input.provider !== 'apple' || input.providerEnvironment !== 'sandbox' ||
            input.purchaseKind !== 'subscription') return this.consumptionResult(prior, input.billingAccountId);
        const result = await this.resolveSandboxClaim(claims, prior, input, period, now);
        if ('authorized' in result) {
          if (!earlyRenewal || !result.authorized) return result;
          // This is a preflight rejection, never a promise of future access.
          // Recheck the signed proof, permission and refund state on retry.
          if (!prior.subscription_id || !result.expiresAt || period.start >= result.expiresAt.getTime() ||
              !Number.isSafeInteger(period.start) || !Number.isSafeInteger(period.end) || period.end <= period.start)
            return deniedConsumption();
          const current = await transaction('billing_subscriptions').where({
            id: prior.subscription_id, billing_account_id: input.billingAccountId, product_code: input.productCode,
            provider: 'apple', provider_environment: 'sandbox', status: 'active'
          }).first('current_period_end');
          if (!current?.current_period_end || Date.parse(toIso(current.current_period_end)) !== period.start)
            return deniedConsumption();
          // StoreKit can post the next period before it begins. Moving the row
          // early would make a refund target the wrong period. Nothing has been
          // consumed here, and the existing clients honor this Retry-After.
          throw new AppleRenewalPending(period.start - now.getTime());
        }
        replacement = result;
      }
      const claimKey = replacement?.key ?? input.providerTransactionKey;
      const authorizations = await transaction('billing_test_purchase_authorizations')
        // The literal underscores in this reserved prefix must not act as LIKE wildcards.
        .modify(query => {
          if (input.provider === 'apple' && input.providerEnvironment === 'sandbox' && input.purchaseKind === 'subscription')
            query.whereRaw('substr(??, 1, ?) <> ?', ['reason_code', missedTestReasonPrefix.length, missedTestReasonPrefix]);
        })
        .where({
          billing_account_id: input.billingAccountId,
          product_code: input.productCode,
          provider: input.provider,
          provider_environment: input.providerEnvironment,
          provider_product_id: input.providerProductId,
          purchase_kind: input.purchaseKind,
          status: 'active'
        })
        .andWhere('valid_from', '<=', now)
        .andWhere('expires_at', '>', now)
        .orderBy('expires_at', 'asc')
        .orderBy('id', 'asc')
        .forUpdate();
      if (authorizations.length === 0) {
        return {
          authorized: false,
          authorizationId: null,
          consumptionId: null,
          expiresAt: null,
          alreadyConsumed: false
        };
      }

      // The authorization row serializes concurrent uses of the same allowance.
      // Recheck after acquiring that lock so an identical retry observes the
      // consumption committed by the request that acquired it first.
      const claimedAfterLock = await claims.clone().where('c.provider_transaction_key', claimKey).first();
      if (claimedAfterLock) {
        if (replacement) return deniedConsumption();
        return this.consumptionResult(claimedAfterLock, input.billingAccountId);
      }

      let authorization: Record<string, unknown> | undefined;
      for (const candidate of authorizations) {
        if (replacement && period && (Number(candidate.id) <= replacement.afterAuthorizationId ||
            new Date(toIso(candidate.valid_from)).getTime() > period.start ||
            createdAtMillis(candidate.created_at) > period.start)) continue;
        const consumedRow = await transaction('billing_test_purchase_consumptions')
          .where({ authorization_id: candidate.id })
          .countDistinct({ count: 'provider_transaction_key' })
          .first();
        if (Number(consumedRow?.count ?? 0) < Number(candidate.max_distinct_transactions)) {
          authorization = candidate;
          break;
        }
      }
      if (!authorization) {
        const exhaustedAuthorization = authorizations[0];
        return {
          authorized: false,
          authorizationId: Number(exhaustedAuthorization.id),
          consumptionId: null,
          expiresAt: new Date(toIso(exhaustedAuthorization.expires_at)),
          alreadyConsumed: false
        };
      }

      await transaction('billing_test_purchase_consumptions')
        .insert({
          authorization_id: authorization.id,
          billing_account_id: input.billingAccountId,
          provider: input.provider,
          provider_environment: input.providerEnvironment,
          provider_product_id: input.providerProductId,
          purchase_kind: input.purchaseKind,
          provider_transaction_key: claimKey
        })
        .onConflict(['provider', 'provider_environment', 'provider_transaction_key'])
        .ignore();

      const claimed = await transaction('billing_test_purchase_consumptions')
        .where({
          provider: input.provider,
          provider_environment: input.providerEnvironment,
          provider_transaction_key: claimKey
        })
        .first();
      if (!claimed || Number(claimed.authorization_id) !== Number(authorization.id)) {
        return {
          authorized: false,
          authorizationId: claimed ? Number(claimed.authorization_id) : null,
          consumptionId: null,
          expiresAt: null,
          alreadyConsumed: Boolean(claimed)
        };
      }
      return {
        authorized: true,
        authorizationId: Number(authorization.id),
        consumptionId: Number(claimed.id),
        expiresAt: new Date(toIso(authorization.expires_at)),
        alreadyConsumed: false,
        ...(replacement ? { replacementTransactionKey: claimKey } : {})
      };
    });
  }

  private async resolveSandboxClaim(
    claims: Knex.QueryBuilder, prior: Record<string, unknown>, input: TestPurchaseAuthorizationRequest,
    period: NonNullable<TestPurchaseAuthorizationRequest['appleSandboxPeriod']>, now: Date
  ): Promise<TestPurchaseAuthorizationResult | { key: string; afterAuthorizationId: number }> {
    if (!matchesConsumption(prior, input)) return deniedConsumption();
    const previous = this.consumptionResult(prior, input.billingAccountId);
    if (previous.expiresAt && previous.expiresAt > now)
      return prior.authorization_status === 'active' ? previous : deniedConsumption();

    // Preserve the original chain claim. A later purchase uses a separate
    // immutable key in the same unique index. Only fixed-length digests and
    // the signed start time are stored. The account lock serializes changes.
    if (!prior.subscription_id || !isPeriodKey(input.providerTransactionKey) || !isPeriodKey(period.transactionKey) ||
        !Number.isSafeInteger(period.start) || period.start <= 0 ||
        !Number.isSafeInteger(period.end) || period.end <= Math.max(period.start, now.getTime())) return deniedConsumption();
    const advance = period.start > now.getTime();
    if (advance && !period.renewal) return deniedConsumption();
    const prefix = input.providerTransactionKey + ':purchase:';
    const latest = await claims.clone().where('c.billing_account_id', input.billingAccountId)
      .where('c.provider_transaction_key', 'like', prefix + '%').orderBy('c.id', 'desc').first();
    const anchor = prefix + period.start + ':' + period.transactionKey;
    if (latest) {
      const key = String(latest.provider_transaction_key);
      if (!matchesConsumption(latest, { ...input, providerTransactionKey: key })) return deniedConsumption();
      const start = Number(key.slice(prefix.length).split(':')[0]);
      const active = this.consumptionResult(latest, input.billingAccountId);
      if (active.expiresAt && active.expiresAt > now) {
        // Replays of the exact purchase and subsequent renewals share its
        // cutoff. No older period may borrow the newer authorization.
        if (latest.authorization_status !== 'active' ||
            !(key === anchor || (period.renewal && period.start > start))) return deniedConsumption();
        if (advance && (!latest.subscription_id || Number(latest.subscription_id) !== Number(prior.subscription_id)))
          return deniedConsumption();
        return { ...active, replacementTransactionKey: key };
      }
    }
    const last = latest ?? prior;
    if (!period.canStartNewPurchase || period.renewal || period.transactionKey === input.providerTransactionKey ||
        period.start < new Date(toIso(last.authorization_expires_at)).getTime())
      return deniedConsumption();
    return { key: anchor, afterAuthorizationId: Number(last.authorization_id) };
  }

  async finalizeTestPurchaseConsumption(
    input: FinalizeTestPurchaseConsumptionInput
  ): Promise<TestPurchaseConsumptionFinalizationResult> {
    return this.db.transaction(async (transaction) => {
      if (!await this.lockTestPurchaseAccount(transaction,input.billingAccountId)) return 'conflict';
      const consumptionQuery = transaction('billing_test_purchase_consumptions as consumption')
        .join(
          'billing_test_purchase_authorizations as authorization',
          'authorization.id',
          'consumption.authorization_id'
        )
        .where('consumption.id', input.consumptionId)
        .modify(query => {
          if (input.provider === 'apple' && input.providerEnvironment === 'sandbox' && input.purchaseKind === 'subscription')
            query.whereRaw('substr(??, 1, ?) <> ?', ['authorization.reason_code', missedTestReasonPrefix.length, missedTestReasonPrefix]);
        })
        .select('consumption.*', 'authorization.product_code as authorization_product_code',
          'authorization.status as authorization_status', 'authorization.expires_at as authorization_expires_at');
      consumptionQuery.forUpdate();
      const consumption = await consumptionQuery.first();
      if (!consumption || !matchesConsumption(consumption, input)) return 'conflict';
      if (input.provider === 'apple' && input.providerEnvironment === 'sandbox' &&
          input.providerTransactionKey.includes(':purchase:') &&
          (consumption.authorization_status !== 'active' ||
            new Date(toIso(consumption.authorization_expires_at)) <= new Date())) return 'conflict';

      const expectedKind = input.fulfillment.kind === 'purchase' ? 'consumable' : 'subscription';
      if (String(consumption.purchase_kind) !== expectedKind) return 'conflict';

      const purchaseId = nullableId(consumption.purchase_id);
      const subscriptionId = nullableId(consumption.subscription_id);
      if (purchaseId !== null || subscriptionId !== null) {
        return matchesExistingFulfillment(input, purchaseId, subscriptionId) ? 'already_linked' : 'conflict';
      }

      const targetMatches =
        input.fulfillment.kind === 'purchase'
          ? await purchaseMatches(transaction, input, input.fulfillment)
          : await subscriptionMatches(transaction, input, input.fulfillment);
      if (!targetMatches) return 'conflict';

      const update =
        input.fulfillment.kind === 'purchase'
          ? { purchase_id: input.fulfillment.internalId }
          : { subscription_id: input.fulfillment.internalId };
      const changed = await transaction('billing_test_purchase_consumptions')
        .where({ id: input.consumptionId })
        .whereNull('purchase_id')
        .whereNull('subscription_id')
        .update(update);
      if (changed === 1) return 'linked';

      const current = await transaction('billing_test_purchase_consumptions')
        .where({ id: input.consumptionId })
        .first();
      return current &&
        matchesExistingFulfillment(input, nullableId(current.purchase_id), nullableId(current.subscription_id))
        ? 'already_linked'
        : 'conflict';
    });
  }

  private async lockTestPurchaseAccount(transaction: Knex.Transaction, account: number): Promise<boolean> {
    // Account -> authorization/consumption is the same order as fulfillment and deletion.
    // Do not reject deletion-pending state here: accepted work must still reconcile.
    const query = transaction('billing_accounts').where({id:account});
    if (transaction.client.config.client === 'pg') query.forUpdate();
    const row = await query.first('id');
    await new WorkLeaseDao(transaction).assertExecutionAuthority();
    return Boolean(row);
  }

  async getOrCreateAppleAccountToken(input: {
    billingAccountId: number;
    productCode: string;
    bundleId: string;
    providerEnvironment: 'production' | 'sandbox';
    preferredToken?: string | undefined;
  }): Promise<string> {
    return this.db.transaction(async (transaction) => {
      await this.lockAccount(transaction, input.billingAccountId, input.productCode);

      return new ReviewAccessDao(transaction).insertOrReadAppleAccountToken(input);
    });
  }

  private async insertOrReadAppleAccountToken(input: {
    billingAccountId: number;
    productCode: string;
    bundleId: string;
    providerEnvironment: 'production' | 'sandbox';
    preferredToken?: string | undefined;
  }): Promise<string> {
    const existing = await this.db('billing_apple_account_links')
      .where({
        billing_account_id: input.billingAccountId,
        bundle_id: input.bundleId,
        provider_environment: input.providerEnvironment
      })
      .first();
    if (existing) return String(existing.app_account_token);

    const token = input.preferredToken ?? randomUUID();
    await this.db('billing_apple_account_links')
      .insert({
        billing_account_id: input.billingAccountId,
        product_code: input.productCode,
        bundle_id: input.bundleId,
        provider_environment: input.providerEnvironment,
        app_account_token: token
      })
      .onConflict(['billing_account_id', 'bundle_id', 'provider_environment'])
      .ignore();
    const result = await this.db('billing_apple_account_links')
      .where({
        billing_account_id: input.billingAccountId,
        bundle_id: input.bundleId,
        provider_environment: input.providerEnvironment
      })
      .first();
    return String(result.app_account_token);
  }

  findAppleAccountByToken(input: {
    bundleId: string;
    providerEnvironment: 'production' | 'sandbox';
    appAccountToken: string;
  }): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_apple_account_links as link')
      .join('billing_accounts as account', 'account.id', 'link.billing_account_id')
      .where({
        'link.bundle_id': input.bundleId,
        'link.provider_environment': input.providerEnvironment,
        'link.app_account_token': input.appAccountToken
      })
      .select('link.*', 'account.external_account_id', 'account.external_account_type')
      .first();
  }

  async revokeAllForAccount(billingAccountId: number, actorSubject: string, reasonCode: string): Promise<void> {
    await this.db.transaction(async (transaction) => {
      await this.lockAccount(transaction, billingAccountId);
      const grants = await transaction('billing_plan_access_grants')
        .where({ billing_account_id: billingAccountId, status: 'active' })
        .orderBy('id');
      for (const grant of grants) {
        await new ReviewAccessDao(transaction).revokePlanAccessGrant({
          id: Number(grant.id),
          expectedVersion: Number(grant.version),
          actorSubject,
          reasonCode
        });
      }
      await transaction('billing_test_purchase_authorizations')
        .where({ billing_account_id: billingAccountId, status: 'active' })
        .update({
          status: 'revoked',
          revoked_at: transaction.fn.now(),
          revoked_by_subject: actorSubject,
          revocation_reason_code: reasonCode,
          version: transaction.raw('version + 1'),
          updated_at: transaction.fn.now()
        });
      await transaction('billing_apple_account_links').where({ billing_account_id: billingAccountId }).delete();
    });
  }

  private requireRow(tableName: string, id: number): Promise<Record<string, unknown>> {
    return this.db(tableName).where({ id }).first() as Promise<Record<string, unknown>>;
  }

  private consumptionResult(row: Record<string, unknown>, billingAccountId: number): TestPurchaseAuthorizationResult {
    return {
      authorized: Number(row.billing_account_id) === billingAccountId,
      authorizationId: Number(row.authorization_id),
      consumptionId: Number(row.billing_account_id) === billingAccountId ? Number(row.id) : null,
      expiresAt: row.authorization_expires_at ? new Date(toIso(row.authorization_expires_at)) : null,
      alreadyConsumed: true
    };
  }

  private async withConsumptionCount(row: Record<string, unknown>): Promise<Record<string, unknown>> {
    const count = await this.db('billing_test_purchase_consumptions')
      .where({ authorization_id: row.id })
      .countDistinct({ count: 'provider_transaction_key' })
      .first();
    return { ...row, consumed_distinct_transactions: Number(count?.count ?? 0) };
  }
}

function deniedConsumption(): TestPurchaseAuthorizationResult {
  return { authorized: false, authorizationId: null, consumptionId: null, expiresAt: null, alreadyConsumed: true };
}

function isPeriodKey(key: string): boolean {
  return /^[a-f0-9]{64}$/.test(key);
}

function createdAtMillis(value: unknown): number {
  // SQLite CURRENT_TIMESTAMP is UTC without a timezone suffix.
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value))
    return Date.parse(value.replace(' ', 'T') + 'Z');
  return Date.parse(toIso(value));
}

function matchesConsumption(row: Record<string, unknown>, input: TestPurchaseAuthorizationRequest): boolean {
  return (
    Number(row.billing_account_id) === input.billingAccountId &&
    String(row.authorization_product_code) === input.productCode &&
    String(row.provider) === input.provider &&
    String(row.provider_environment) === input.providerEnvironment &&
    String(row.provider_product_id) === input.providerProductId &&
    String(row.purchase_kind) === input.purchaseKind &&
    String(row.provider_transaction_key) === input.providerTransactionKey
  );
}

function matchesExistingFulfillment(
  input: FinalizeTestPurchaseConsumptionInput,
  purchaseId: number | null,
  subscriptionId: number | null
): boolean {
  return input.fulfillment.kind === 'purchase'
    ? purchaseId === input.fulfillment.internalId && subscriptionId === null
    : subscriptionId === input.fulfillment.internalId && purchaseId === null;
}

async function purchaseMatches(
  transaction: Knex.Transaction,
  input: FinalizeTestPurchaseConsumptionInput,
  fulfillment: { kind: 'purchase'; internalId: number; providerResourceId: string }
): Promise<boolean> {
  const row = await transaction('billing_purchases')
    .where({
      id: fulfillment.internalId,
      billing_account_id: input.billingAccountId,
      product_code: input.productCode,
      provider: input.provider,
      provider_environment: input.providerEnvironment,
      provider_checkout_session_id: fulfillment.providerResourceId
    })
    .first();
  return Boolean(row);
}

async function subscriptionMatches(
  transaction: Knex.Transaction,
  input: FinalizeTestPurchaseConsumptionInput,
  fulfillment: { kind: 'subscription'; internalId: number; providerResourceId: string }
): Promise<boolean> {
  const row = await transaction('billing_subscriptions')
    .where({
      id: fulfillment.internalId,
      billing_account_id: input.billingAccountId,
      product_code: input.productCode,
      provider: input.provider,
      provider_environment: input.providerEnvironment,
      provider_subscription_id: fulfillment.providerResourceId
    })
    .first();
  return Boolean(row);
}

function nullableId(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}
