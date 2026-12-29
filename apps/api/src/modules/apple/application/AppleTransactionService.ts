import type {
  AppleTransactionVerifyRequest,
  AppleTransactionVerifyResponse,
  CheckoutCreditGrantSummary,
  SubscriptionStatus,
  UsageCreditGrantDto
} from '@billing/types';
import { createHash } from 'node:crypto';
import {
  VerificationException,
  VerificationStatus,
  type JWSRenewalInfoDecodedPayload,
  type JWSTransactionDecodedPayload,
  type ResponseBodyV2DecodedPayload
} from '@apple/app-store-server-library';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { AppleRecoveryRepository, Chain, Claim, RecoveryActivation } from '../domain/AppleRecoveryRepository.js';
import type { RecoveryPeriod } from '../domain/AppleRecoveryHistory.js';
import { badRequest, conflict, HttpError, notFound } from '../../../http/errors.js';
import type { BillingAccountRepository } from '../../accounts/domain/BillingAccountRepository.js';
import type { EntitlementGrantRepository } from '../../entitlement-grants/domain/EntitlementGrantRepository.js';
import type { EntitlementRepository } from '../../entitlements/domain/EntitlementRepository.js';
import type { ProviderPriceRepository } from '../../provider-mappings/domain/ProviderPriceRepository.js';
import type { BillingProviderRegistry } from '../../providers/domain/BillingProviderRegistry.js';
import type { PurchaseRepository } from '../../purchases/domain/PurchaseRepository.js';
import { parseProviderPeriodEnd } from '../../subscriptions/domain/ProviderPeriod.js';
import type { SubscriptionRepository } from '../../subscriptions/domain/SubscriptionRepository.js';
import { TimelineService } from '../../timeline/application/TimelineService.js';
import type { LoggerService } from '../../../logging/LoggerService.js';
import { applePhase, timeAppleVerification } from '../../../telemetry/AppleVerificationTiming.js';
import { safeErrorMetadata } from '../../../telemetry/SafeTelemetry.js';
import { ProductEventService } from '../../product-events/application/ProductEventService.js';
import { UsageService } from '../../usage/application/UsageService.js';
import { TestPurchaseAuthorizationService } from '../../review-access/application/TestPurchaseAuthorizationService.js';
import type {
  TestPurchaseAuthorizationResult,
  TestPurchaseFulfillmentReference
} from '../../review-access/application/ReviewAccessDtos.js';
import type { ReviewAccessRepository } from '../../review-access/domain/ReviewAccessRepository.js';
import type { ReviewAccessOptions } from '../../review-access/domain/ReviewAccessOptions.js';
import { AppleRenewalPending } from './AppleRenewalPending.js';
import { boundSnapshot, MissingSandboxChain, SANDBOX_RECHECK_WINDOW_MS,
  type AppleReconciliationResult, type AppleSubscriptionSnapshot } from '../domain/AppleSubscriptionObservation.js';
import type { AppleStatusTarget } from '../domain/AppleStatusQueue.js';

@injectable()
export class AppleTransactionService {
  constructor(
    @inject(TYPES.AccountRepository) private readonly accounts: BillingAccountRepository,
    @inject(TYPES.ProviderMappingRepository) private readonly mappings: ProviderPriceRepository,
    @inject(TYPES.SubscriptionRepository) private readonly subscriptions: SubscriptionRepository,
    @inject(TYPES.PurchaseRepository) private readonly purchases: PurchaseRepository,
    @inject(TYPES.EntitlementRepository) private readonly entitlements: EntitlementRepository,
    @inject(TYPES.EntitlementGrantRepository) private readonly grants: EntitlementGrantRepository,
    @inject(TYPES.BillingProviderRegistry) private readonly providers: BillingProviderRegistry,
    @inject(TYPES.TimelineService) private readonly timeline: TimelineService,
    @inject(TYPES.UsageService) private readonly usage: UsageService,
    @inject(TYPES.ProductEventService) private readonly productEvents: ProductEventService,
    @inject(TYPES.LoggerService) private readonly logger: LoggerService,
    @inject(TYPES.TestPurchaseAuthorizationService) private readonly testPurchases: TestPurchaseAuthorizationService,
    @inject(TYPES.ReviewAccessRepository) private readonly reviewAccess: ReviewAccessRepository,
    @inject(TYPES.ReviewAccessOptions) private readonly reviewOptions: ReviewAccessOptions,
    @inject(TYPES.AppleRecoveryRepository) private readonly recovery: AppleRecoveryRepository
  ) {}

  async verify(productCode: string, input: AppleTransactionVerifyRequest, operationId?: string): Promise<AppleTransactionVerifyResponse> {
    return timeAppleVerification(this.logger, 'appleProofMs', () => this.verifyRequest(productCode, input, operationId));
  }

  private async verifyRequest(productCode: string, input: AppleTransactionVerifyRequest, operationId?: string) {
    if (!input.recoverSubscription && !input.applyMissedPurchase) return this.verifyCore(productCode, input);
    let financialWorkStarted = false;
    try {
      return await this.verifyCore(productCode, input, operationId, () => { financialWorkStarted = true; });
    } catch (error) {
      if (error instanceof HttpError && error.code === 'apple_recovery_processing') throw error;
      if (!financialWorkStarted && error instanceof AppleRenewalPending) throw error;
      if (financialWorkStarted) {
        if (error instanceof HttpError && ['apple_account_binding_mismatch', 'test_purchase_not_authorized',
            'apple_recovery_review_required', 'apple_recovery_unavailable'].includes(error.code ?? ''))
          throw new HttpError(503, 'Recovery requires reconciliation', 'Check recovery status.', 'apple_recovery_processing', 5);
        throw error;
      }
      if (error instanceof HttpError && ['apple_account_binding_mismatch', 'test_purchase_not_authorized',
          'apple_recovery_unavailable', 'apple_recovery_review_required'].includes(error.code ?? '')) throw error;
      if (error instanceof HttpError && error.status < 500)
        throw new HttpError(error.status === 400 ? 400 : 409, 'Recovery did not start', 'Review the subscription before continuing.',
          error.status === 400 ? 'apple_recovery_invalid_proof' : 'apple_recovery_unavailable');
      throw new HttpError(503, 'Recovery did not start', 'Retry when Apple and Billing are available.', 'apple_recovery_preflight_unavailable', 5);
    }
  }

  private async verifyCore(productCode: string, input: AppleTransactionVerifyRequest, operationId?: string, beginFinancialWork?: () => void) {
    this.logger.info('Apple transaction verification requested.', {
      productCode,
      hasSignedTransactionInfo: Boolean(input.signedTransactionInfo),
      hasTransactionId: Boolean(input.transactionId)
    });

    let verified = await this.verifyAppleInput(input);
    applePhase('appleMappingMs');
    this.logVerifiedTransaction('Apple transaction decoded.', productCode, verified.transaction);

    const mapping = await this.mappingForTransaction(verified.transaction);
    this.logger.info('Apple provider mapping selected.', {
      productCode,
      mappingProductCode: mapping.productCode,
      planCode: mapping.planCode,
      provider: 'apple',
      productId: verified.transaction.productId
    });
    if (mapping.productCode !== productCode) badRequest('Apple transaction product does not belong to the authenticated service identity.');

    applePhase('appleAccountMs');
    const account = await this.accounts.upsert({
      productCode,
      accountId: input.accountId,
      accountType: input.accountType,
      email: input.email,
      displayName: input.displayName
    });

    if (input.applyMissedPurchase) {
      applePhase('appleSettlementMs');
      if (!input.signedTransactionInfo || input.recoverSubscription) badRequest('A distinct signed settlement request is required.');
      return this.applyMissedPurchase(productCode, Number(account.id), input.accountId, mapping.planCode, verified, operationId);
    }

    if (input.recoverSubscription) {
      applePhase('appleRecoveryMs');
      if (!input.signedTransactionInfo) badRequest('Recovery requires a signed transaction.');
      verified = await this.recover(productCode, Number(account.id), mapping.planCode, verified, beginFinancialWork!, operationId, input.accountId);
      const chain = chainFor(productCode,verified);
      if (await this.recovery.delivered(chain,Number(account.id),verified.transaction.transactionId!,verified.transaction.productId!))
        return this.recoveredDelivery(productCode,Number(account.id),mapping.planCode,verified);

    }
    return this.fulfillDirect(productCode, Number(account.id), mapping.planCode, verified, beginFinancialWork);
  }

  private async recoveredDelivery(productCode: string, account: number, plan: string,
    verified: AppleVerifiedTransaction): Promise<AppleTransactionVerifyResponse> {
    const tx = verified.transaction;
    const subscription = await this.subscriptions.findByProvider('apple',tx.originalTransactionId!,verified.providerEnvironment);
    if (!subscription || Number(subscription.billingAccountId) !== account)
      conflict('Recovery ownership changed after delivery.', 'apple_recovery_processing');
    // Linking already committed activation and delivery. Never replay fulfillment
    // here: a concurrent refund may have canceled the committed period meanwhile.
    const entitled = ['active','trialing'].includes(String(subscription.status)) &&
      (!subscription.currentPeriodEnd || new Date(String(subscription.currentPeriodEnd)).getTime() > Date.now());
    return {provider:'apple',productCode,planCode:plan,status:String(subscription.status),fulfilled:true,
      transactionId:tx.transactionId!,originalTransactionId:tx.originalTransactionId ?? null,productId:tx.productId!,
      subscriptionId:tx.originalTransactionId,subscriptionEntitled:entitled};
  }

  private async fulfillDirect(productCode: string, billingAccountId: number, planCode: string, verified: AppleVerifiedTransaction, beginFinancialWork?: () => void) {
    applePhase('appleBindingMs');
    await this.assertDirectPurchaseBinding(billingAccountId, verified);
    if (verified.transaction.type === 'Auto-Renewable Subscription') {
      const chain = chainFor(productCode, verified);
      const owner = await this.subscriptions.findByProvider('apple', chain.chainId, chain.environment);
      if (owner && Number(owner.billingAccountId) !== billingAccountId)
        badRequest('Apple subscription belongs to a different account.', 'apple_account_binding_mismatch');
      // Account recovery has its own transactional flow. Never signal a safe
      // preflight retry once that flow may have changed financial state.
      if (!beginFinancialWork) deferUpcomingRenewal(verified);
    }
    applePhase('appleAuthorizationMs');
    const testAuthorization = await this.authorizeTestPurchase(billingAccountId, productCode, verified, 'direct');
    beginFinancialWork?.();

    return this.fulfillKnownTransaction({
      productCode,
      billingAccountId,
      planCode,
      verified,
      testAuthorization,
      eventType: 'APPLE.TRANSACTION.VERIFIED'
    });
  }

  async resolve(productCode: string, accountId: string, signed: string) {
    const verified = await this.verifyAppleInput({ accountId, accountType: 'user', signedTransactionInfo: signed });
    const tx = verified.transaction;
    const mapping = await this.mappingForTransaction(tx);
    if (mapping.productCode !== productCode || !tx.transactionId || !tx.productId)
      badRequest('Invalid product or transaction for this service.');
    const chain = chainFor(productCode, verified);
    const subscription = tx.type === 'Auto-Renewable Subscription';
    const account = await this.accounts.findRow(productCode, accountId);
    const result = (disposition: string, finishAllowed = false, subscriptionState: string | null = null) => ({
      version: 1, disposition, finishAllowed, subscriptionState, accountScope: accountId,
      transactionId: tx.transactionId, environment: chain.environment, productId: tx.productId, productType: tx.type
    });
    if (!account || account.deleted_at || account.deletion_requested_at) return result('ownership_unknown');
    const id = Number(account.id);
    if (!subscription) {
      const purchase = await this.purchases.findByProviderSession('apple',tx.transactionId,chain.environment);
      if (purchase?.status === 'refunded') return result('revoked');
    }
    const delivered = await this.recovery.delivered(chain, id, tx.transactionId, tx.productId) ||
      Boolean(subscription && tx.purchaseDate && await this.recovery.historicallyDelivered(chain, id, tx.transactionId, tx.purchaseDate, mapping.planCode));
    const expired = subscription && Boolean(tx.expiresDate && tx.expiresDate <= Date.now());
    if (tx.revocationDate || await this.recovery.missedPeriodRevoked(chain,tx.transactionId,tx.purchaseDate)) return result('revoked');
    if (delivered) return result(expired ? 'expired_previously_delivered' : 'delivered', true);
    const link = await this.tokenLink(verified);

    if (subscription) {
      const owner = await this.subscriptions.findByProvider('apple', chain.chainId, chain.environment);
      if (!expired && !tx.appAccountToken && owner && Number(owner.billingAccountId) === id)
        return result('verify_required');
      if ((owner && Number(owner.billingAccountId) !== id) || expired) {
        const current = await this.currentState(chain);
        const state = ['unknown', 'active', 'expired', 'billing_retry', 'grace_period', 'revoked'][current.status] ?? 'unknown';
        if (owner && Number(owner.billingAccountId) !== id && (!expired || state === 'active')) {
          const decision = await this.recoveryDecision(chain, Number(owner.billingAccountId), id, verified, current);
          if (!expired || decision.periods.some(p => p.transaction === tx.transactionId))
            return result(decision.disposition, false, state);
        }
        if (expired && current.status === 2 && owner) {
          if (await this.historicalCompletion(chain,id,verified,mapping.planCode))
            return result('historical_delivery_acknowledged',true,state);
          const evidence = await this.missedPurchaseEvidence(chain,id,Number(owner.billingAccountId),mapping.planCode,verified,current,true);
          if (evidence === 'sandbox_test_declined') return result(evidence, true, state);
          if (evidence) return result('missed_purchase_available',false,state);
        }
        if (expired) return result('expired_delivery_unconfirmed', false, state);
      }
    }
    if (!subscription && !tx.appAccountToken) {
      const purchase = await this.purchases.findByProviderSession('apple', tx.transactionId, chain.environment);
      if (purchase && purchase.billingAccountId === id && purchase.productCode === productCode) return result('verify_required');
    }
    if (subscription && !expired && (await this.recovery.cutover(chain, id))?.transaction === tx.transactionId)
      return result('recovery_processing');
    if (link && Number(link.billing_account_id) !== id) return result('different_owner');
    return result(link ? 'verify_required' : 'ownership_unknown');
  }

  private async historicalCompletion(chain: Chain, destination: number, verified: AppleVerifiedTransaction, plan: string): Promise<boolean> {
    const tx=verified.transaction;
    if (tx.inAppOwnershipType!=='PURCHASED' || tx.isUpgraded || !tx.price || !Number.isFinite(tx.price) || tx.price<=0 ||
      !tx.transactionId || !tx.productId || !tx.purchaseDate || !tx.expiresDate) return false;
    return this.recovery.deletedOwnerDelivered(chain,destination,{transaction:tx.transactionId,product:tx.productId,
      start:tx.purchaseDate,end:tx.expiresDate},plan);
  }

  private async missedPurchaseEvidence(chain: Chain, destination: number, source: number, plan: string,
    submitted: AppleVerifiedTransaction, current: {status:number; verified:AppleVerifiedTransaction}, resolving = false) {
    const policy = this.reviewOptions.apple.recoveryEnvironment;
    const latest = current.verified.transaction;
    if ((policy !== 'dual' && policy !== chain.environment) || current.status !== 2 || !latest.expiresDate ||
        latest.expiresDate > Date.now() || latest.revocationDate || latest.productId !== submitted.transaction.productId ||
        submitted.transaction.revocationDate || latest.inAppOwnershipType !== 'PURCHASED' ||
        Number((await this.tokenLink(current.verified))?.billing_account_id) !== destination ||
        Number((await this.tokenLink(submitted))?.billing_account_id) !== destination) return undefined;
    const previous = await this.accounts.findById(source);
    if (!previous || previous.deletion_requested_at || previous.deletion_operation_id ||
        (source !== destination && !previous.deleted_at)) return undefined;
    let periods: RecoveryPeriod[];
    try {
      periods = await this.appleProvider().recoveryPeriods(current.verified,
        source === destination ? null : new Date(previous.deleted_at as string).getTime());
    } catch { throw new HttpError(503,'Apple history unavailable','Retry when signed history is available.','apple_status_unavailable',5); }
    const claim = { ...chain,source,destination };
    const tx = submitted.transaction;
    const target = periods.find(p => p.transaction === tx.transactionId);
    if (!target) {
      this.logger.info('Apple missed purchase has no matching signed history period.', { environment: chain.environment });
      return undefined;
    }
    if (await this.recovery.missedPeriodsEligible(claim,periods,plan))
      return {claim,periods,token:latest.appAccountToken!,gap:undefined};

    // A missed renewal has no activation to repair. Only a previously served,
    // same-owner chain can establish a new claim, for the signed period alone.
    const tail = periods.at(-1)!;
    const options = this.reviewOptions;
    const isolated = options.apple.verificationMode === 'sandbox' &&
      options.testPurchaseAuthorizationMode === 'enforce' && policy === 'sandbox';
    // This terminal test rejection is neither delivery nor permission to issue a benefit.
    // Keep the real-payment, App Review and settlement paths independent of this policy.
    if (resolving && isolated && process.env.APP_ENVIRONMENT === 'staging' &&
        chain.environment === 'sandbox' && source === destination &&
        this.matchesSandboxPeriod(submitted, chain, target, target === periods[0]) &&
        this.matchesSandboxPeriod(current.verified, chain, tail, tail === periods[0]) &&
        tx.subscriptionGroupIdentifier === latest.subscriptionGroupIdentifier &&
        tx.appAccountToken!.toLowerCase() === latest.appAccountToken!.toLowerCase() &&
        await this.recovery.sandboxTestDeclined(claim, periods, plan, options.apple.bundleId, tx.appAccountToken!))
      return 'sandbox_test_declined' as const;
    if (source !== destination || (chain.environment === 'sandbox' && !isolated) ||
        current.verified.providerEnvironment !== chain.environment || latest.originalTransactionId !== chain.chainId ||
        latest.transactionId !== tail.transaction || latest.purchaseDate !== tail.start || latest.expiresDate !== tail.end ||
        tx.productId !== target.product || tx.purchaseDate !== target.start || tx.expiresDate !== target.end ||
        tx.transactionReason !== 'RENEWAL' || tx.inAppOwnershipType !== 'PURCHASED' || tx.isUpgraded ||
        !tx.price || !Number.isFinite(tx.price) || tx.price <= 0 || !tx.subscriptionGroupIdentifier ||
        tx.subscriptionGroupIdentifier !== latest.subscriptionGroupIdentifier || !tx.appAccountToken ||
        tx.appAccountToken.toLowerCase() !== latest.appAccountToken?.toLowerCase()) return undefined;
    const gap = { history: periods, target };
    if (!await this.recovery.renewalGapAvailable(claim,gap,plan)) {
      this.logger.info('Apple renewal requires additional delivery evidence or authorization.', { environment: chain.environment });
      return undefined;
    }
    this.logger.info('Apple missed renewal is eligible for explicit confirmation.', { environment: chain.environment });
    return {claim,periods:[target],token:latest.appAccountToken!,gap};
  }

  private matchesSandboxPeriod(proof: AppleVerifiedTransaction, chain: Chain, period: RecoveryPeriod, first: boolean) {
    const tx = proof.transaction;
    return proof.providerEnvironment === 'sandbox' && tx.environment === 'Sandbox' &&
      tx.bundleId === this.reviewOptions.apple.bundleId && Boolean(tx.appAccountToken && tx.subscriptionGroupIdentifier) &&
      tx.type === 'Auto-Renewable Subscription' && tx.inAppOwnershipType === 'PURCHASED' &&
      tx.transactionReason === (first ? 'PURCHASE' : 'RENEWAL') && !tx.isUpgraded && !tx.revocationDate &&
      Number.isFinite(tx.price) && Number(tx.price) > 0 && tx.originalTransactionId === chain.chainId &&
      tx.transactionId === period.transaction && tx.productId === period.product &&
      tx.purchaseDate === period.start && tx.expiresDate === period.end;
  }

  private async applyMissedPurchase(productCode: string, destination: number, external: string, plan: string,
    submitted: AppleVerifiedTransaction, operationId?: string): Promise<AppleTransactionVerifyResponse> {
    const chain = chainFor(productCode,submitted);
    const tx = submitted.transaction;
    if (tx.type !== 'Auto-Renewable Subscription' || !tx.transactionId || !tx.productId || !tx.expiresDate ||
        tx.expiresDate > Date.now() || tx.revocationDate || await this.recovery.missedPeriodRevoked(chain,tx.transactionId,tx.purchaseDate))
      conflict('This transaction is unavailable for settlement.','apple_recovery_unavailable');
    const reply = { provider:'apple' as const,productCode,planCode:plan,status:'expired',fulfilled:true,
      transactionId:tx.transactionId,originalTransactionId:chain.chainId,productId:tx.productId,subscriptionEntitled:false };
    if (operationId) await this.recovery.trackOperation(operationId,external,chain,destination,tx.transactionId,tx.productId,true);
    if (await this.recovery.delivered(chain,destination,tx.transactionId,tx.productId)) return reply;
    const owner = await this.subscriptions.findByProvider('apple',chain.chainId,chain.environment);
    const current = await this.currentState(chain);
    const evidence = owner && await this.missedPurchaseEvidence(chain,destination,Number(owner.billingAccountId),plan,submitted,current);
    if (!evidence || evidence === 'sandbox_test_declined')
      conflict('Missed purchase ownership or delivery needs review.','apple_recovery_review_required');
    // Gap settlements cannot use a purchase permission. The separate Sandbox
    // authorization is checked and consumed inside the settlement transaction.
    const authorization = evidence.gap ? { expiresAt: null, consumptionId: null }
      : await this.authorizeTestPurchase(destination, productCode, current.verified,
        evidence.claim.source !== destination ? 'recovery' : 'settlement');
    const periods = await Promise.all(evidence.periods.map(async p => ({ ...p, grant: await this.usage.prepareSubscriptionCredits({
      productCode,planCode:plan,billingAccountId:destination,provider:'apple',providerEnvironment:chain.environment,
      providerSubscriptionId:chain.chainId,periodStart:new Date(p.start),periodEnd:new Date(p.end)
    }) })));
    try {
      await this.recovery.settleMissedPeriods(evidence.claim,periods,plan,evidence.token,authorization.expiresAt,authorization.consumptionId,operationId,evidence.gap);
    } catch (error) {
      // The settlement transaction rolls back its receipts, credits and access together on a policy rejection.
      if (error instanceof HttpError && error.status < 500) throw error;
      throw new HttpError(503,'Settlement outcome uncertain','Resolve this transaction again.','apple_recovery_processing',5);
    }
    return reply;
  }

  private tokenLink(verified: AppleVerifiedTransaction) {
    return verified.transaction.appAccountToken ? this.reviewAccess.findAppleAccountByToken({
      bundleId: this.reviewOptions.apple.bundleId, providerEnvironment: verified.providerEnvironment,
      appAccountToken: verified.transaction.appAccountToken
    }) : undefined;
  }

  private async currentState(chain: Chain) {
    try { return await this.appleProvider().currentSubscription(chain.chainId, chain.environment); }
    catch { throw new HttpError(503, 'Apple status unavailable', 'Retry subscription status later.', 'apple_status_unavailable', 5); }
  }

  private async recoveryDecision(chain: Chain, source: number, destination: number, submitted: AppleVerifiedTransaction,
    current: { status: number; verified: AppleVerifiedTransaction }): Promise<{ disposition: string; periods: RecoveryPeriod[] }> {
    const deny = (disposition: string) => ({ disposition, periods: [] });
    const previous = await this.accounts.findById(source);
    if (!previous?.deleted_at || previous.deletion_requested_at || previous.deletion_operation_id) return deny('different_owner');
    const policy = this.reviewOptions.apple.recoveryEnvironment;
    const tx = current.verified.transaction;
    if ((policy !== 'dual' && policy !== chain.environment) || current.status !== 1 || tx.revocationDate ||
        !tx.expiresDate || tx.expiresDate <= Date.now() || tx.inAppOwnershipType !== 'PURCHASED' || !tx.purchaseDate ||
        !tx.transactionId || tx.productId !== submitted.transaction.productId || tx.originalTransactionId !== chain.chainId ||
        tx.type !== 'Auto-Renewable Subscription') return deny('recovery_unavailable');
    const owner = Number((await this.tokenLink(current.verified))?.billing_account_id);
    if (owner && owner !== source && owner !== destination) return deny('ownership_unknown');
    const progress = await this.recovery.statusFor(chain, destination);
    let periods: RecoveryPeriod[] = [];
    if (owner === destination && progress !== 'approved' && progress !== 'started_review') {
      try { periods = await this.appleProvider().recoveryPeriods(current.verified, new Date(previous.deleted_at as string).getTime()); }
      catch { throw new HttpError(503, 'Apple history unavailable', 'Retry when signed purchase history is available.', 'apple_status_unavailable', 5); }
    }
    if (tx.transactionId !== submitted.transaction.transactionId &&
        !periods.some(period => period.transaction === submitted.transaction.transactionId)) return deny('recovery_unavailable');
    if ((!periods.length && progress !== 'approved' && progress !== 'started_review') || !await this.recovery.eligibleDestination({ ...chain, source, destination }, periods))
      return deny('recovery_review_required');
    return { disposition: progress?.startsWith('started_') ? 'recovery_processing' : 'recovery_required', periods };
  }

  private async recover(productCode: string, destination: number, planCode: string, submitted: AppleVerifiedTransaction, beginFinancialWork: () => void, operationId: string | undefined, externalAccount: string) {
    if (submitted.transaction.type !== 'Auto-Renewable Subscription' || !submitted.transaction.originalTransactionId)
      badRequest('Only subscriptions support recovery.');
    const chain = chainFor(productCode, submitted);
    const policy = this.reviewOptions.apple.recoveryEnvironment;
    if (policy !== 'dual' && policy !== chain.environment)
      conflict('Recovery is disabled for this Apple environment.', 'apple_recovery_unavailable');
    const current = await this.currentState(chain);
    const verified = current.verified;
    const tx = verified.transaction;
    const trackCurrentPeriod = async () => {
      // Keep early renewals out of the recovery ledger as well as the normal
      // fulfillment path. A later attempt must validate the owner again.
      deferUpcomingRenewal(verified);
      if (operationId && tx.transactionId && tx.productId)
        await this.recovery.trackOperation(operationId, externalAccount, chain, destination, tx.transactionId, tx.productId);
    };
    const owner = await this.subscriptions.findByProvider('apple', chain.chainId, chain.environment);
    const source = Number(owner?.billingAccountId);
    if (!source) conflict('Subscription ownership cannot be established.', 'apple_recovery_unavailable');
    if (source === destination) {
      if (current.status !== 1 || tx.revocationDate || !tx.expiresDate || tx.expiresDate <= Date.now() ||
          tx.inAppOwnershipType !== 'PURCHASED' || tx.transactionId !== submitted.transaction.transactionId ||
          tx.productId !== submitted.transaction.productId) conflict('Recovery requires the current purchased period.', 'apple_recovery_unavailable');
      await this.assertDirectPurchaseBinding(destination, verified);
      await trackCurrentPeriod();
      return verified;
    }
    const decision = await this.recoveryDecision(chain, source, destination, submitted, current);
    if (decision.disposition === 'recovery_review_required')
      conflict('Recovery requires review.', 'apple_recovery_review_required');
    if (!['recovery_required','recovery_processing'].includes(decision.disposition) || !tx.transactionId || !tx.purchaseDate)
      conflict('Ownership or subscription state does not allow recovery.', 'apple_recovery_unavailable');
    await trackCurrentPeriod();
    const claim = { ...chain, source, destination };
    const bound = Number((await this.tokenLink(verified))?.billing_account_id) === destination;
    const authorization = await this.authorizeTestPurchase(destination, productCode, verified, 'recovery');
    const periods = await Promise.all(decision.periods.map(async period => ({ ...period,
      grant: await this.usage.prepareSubscriptionCredits({ productCode, planCode, billingAccountId: destination, provider: 'apple',
        providerEnvironment: chain.environment, providerSubscriptionId: chain.chainId, periodStart: new Date(period.start),
        periodEnd: clampPeriodEnd(new Date(period.end), authorization.expiresAt) })
    })));
    await this.recovery.reserve(claim, periods.length > 0, tx.transactionId, tx.purchaseDate);
    beginFinancialWork();
    let confirmed = verified;
    if (!bound) {
      const token = await this.reviewAccess.getOrCreateAppleAccountToken({ billingAccountId: destination, productCode,
        bundleId: this.reviewOptions.apple.bundleId, providerEnvironment: chain.environment });
      if (!await this.recovery.beginTokenUpdate(claim))
        conflict('Waiting for Apple to confirm the token update.', 'apple_recovery_processing');
      await this.appleProvider().setSubscriptionToken(chain.chainId, chain.environment, token);
      const after = await this.currentState(chain);
      confirmed = after.verified;
      if (after.status !== 1 || confirmed.transaction.transactionId !== tx.transactionId ||
          confirmed.transaction.appAccountToken?.toLowerCase() !== token.toLowerCase())
        conflict('Waiting for Apple to confirm recovery.', 'apple_recovery_processing');
    }
    const periodEnd = clampPeriodEnd(tx.expiresDate ? new Date(tx.expiresDate) : null, authorization.expiresAt);
    const reference = chain.environment + ':' + tx.transactionId;
    const renewal = await this.renewalState(productCode,tx);
    await this.recovery.link(claim, periods, {
      transaction:tx.transactionId,product:tx.productId!,
      currentGrant:periods.some(p=>p.transaction === tx.transactionId) ? null :
        await this.usage.prepareSubscriptionCredits({productCode,planCode,billingAccountId:destination,provider:'apple',
          providerEnvironment:chain.environment,providerSubscriptionId:chain.chainId,
          periodStart:new Date(tx.purchaseDate),periodEnd}),
      lifecycle:{
        subscription:{provider:'apple',providerEnvironment:chain.environment,providerSubscriptionId:chain.chainId,
          billingAccountId:destination,productCode,planCode,status:'active',currentPeriodStart:new Date(tx.purchaseDate),
          currentPeriodEnd:periodEnd,cancelAtPeriodEnd:renewal.cancelAtPeriodEnd,rawProviderStatus:'active',
          metadata:{transaction:confirmed.transaction,signedTransactionInfo:confirmed.signedTransactionInfo}},
        sourceTransactionId:reference,
        activationEvent:{productCode,billingAccountId:destination,eventType:'subscription.activated',
          idempotencyKey:'subscription.activated:apple:'+reference+':account:'+destination,
          source:{provider:'apple',resourceType:'transaction',resourceId:reference},
          payload:{planCode,subscriptionId:chain.chainId,activationTransactionId:tx.transactionId,status:'active',
            currentPeriodStart:new Date(tx.purchaseDate).toISOString(),currentPeriodEnd:periodEnd?.toISOString(),
            cancelAtPeriodEnd:renewal.cancelAtPeriodEnd}}
      },
      authorization:chain.environment === "production" || authorization.consumptionId === null || authorization.consumptionId === undefined ? null : {
        consumptionId:authorization.consumptionId,billingAccountId:destination,productCode,provider:'apple',
        providerEnvironment:chain.environment,providerProductId:tx.productId!,purchaseKind:'subscription',
        providerTransactionKey:opaqueAppleResourceId(chain.environment,chain.chainId+':account:'+destination)}
    });
    return confirmed;
  }

  async reconcileSubscription(target: AppleStatusTarget, signal?: AbortSignal): Promise<AppleReconciliationResult> {
    const { environment, chainId, productCode, billingAccountId } = target;
    const { apple, testPurchaseAuthorizationMode } = this.reviewOptions;
    const review = { outcome: 'review' } as const;
    if (!chainId || !productCode || !Number.isSafeInteger(billingAccountId) || billingAccountId <= 0 ||
        (environment !== 'production' && environment !== 'sandbox') ||
        (apple.verificationMode !== environment && apple.verificationMode !== 'dual') ||
        (environment === 'sandbox' && testPurchaseAuthorizationMode !== 'enforce') ||
        (process.env.APP_ENVIRONMENT === 'staging' && environment !== 'sandbox')) return review;
    const stored = await this.subscriptions.findByProvider('apple', chainId, environment);
    const metadata = stored?.metadata as {transaction?: JWSTransactionDecodedPayload} | undefined;
    const prior = metadata?.transaction;
    if (!stored || stored.productCode !== productCode || Number(stored.billingAccountId) !== billingAccountId ||
        stored.providerEnvironment !== environment || stored.providerSubscriptionId !== chainId ||
        !prior?.transactionId || prior.originalTransactionId !== chainId || !prior.appAccountToken) return review;

    // Fetch and verify outside the database transaction. The persistence layer
    // rechecks the owner, previous receipt, test cutoff and signed ordering under lock.
    const snapshot = await readAppleSnapshot(this.appleProvider(), target, signal);
    if (!snapshot) {
      // A tester may have cleared their history. Only retire rapid retries
      // for old periods. Never infer cancellation from a missing chain.
      const cutoff = Date.now() - SANDBOX_RECHECK_WINDOW_MS;
      const end = parseProviderPeriodEnd(stored.currentPeriodEnd);
      if (!signal?.aborted && environment === 'sandbox' && prior.expiresDate && prior.expiresDate < cutoff &&
          end && end.getTime() < cutoff) return review;
      throw unavailableSnapshot();
    }
    if (!boundSnapshot(target, apple.bundleId, snapshot)) return review;
    const { transaction: tx } = snapshot.verified;
    if (prior.productId !== tx.productId || prior.subscriptionGroupIdentifier !== tx.subscriptionGroupIdentifier ||
        prior.appAccountToken.toLowerCase() !== tx.appAccountToken!.toLowerCase()) return review;
    const mapping = await this.mappingForProductId(tx.productId!);
    if (!mapping || mapping.productCode !== productCode || mapping.planCode !== stored.planCode) return review;
    const link = await this.tokenLink(snapshot.verified);
    if (!link || Number(link.billing_account_id) !== billingAccountId) return review;
    const now = Date.now();
    if (snapshot.status === 3 || snapshot.status === 4)
      return { outcome: snapshot.status === 3 ? 'retry' : 'grace' };
    if (snapshot.status !== 5 && (snapshot.renewalInfo.isInBillingRetryPeriod ||
        (snapshot.renewalInfo.gracePeriodExpiresDate ?? 0) > now)) return review;
    if (snapshot.status === 1 && tx.purchaseDate! > now) {
      if (tx.transactionReason !== 'RENEWAL') return review;
      throw new AppleRenewalPending(tx.purchaseDate! - now);
    }
    if (tx.purchaseDate! > now || ![1, 2, 5].includes(snapshot.status) ||
        (snapshot.status === 5) !== Boolean(tx.revocationDate) ||
        (snapshot.status === 5 && (!Number.isSafeInteger(tx.revocationDate) || tx.revocationDate! > now)) ||
        (snapshot.status === 1 && tx.expiresDate! <= now) || (snapshot.status === 2 && tx.expiresDate! > now))
      return review;
    const renewal = await this.renewalState(productCode, tx, snapshot.renewalInfo);
    const currentGrant = snapshot.status === 1 && prior.transactionId !== tx.transactionId
      ? await this.usage.prepareSubscriptionCredits({ productCode, planCode: mapping.planCode, billingAccountId,
          provider: 'apple', providerEnvironment: environment, providerSubscriptionId: chainId,
          periodStart: new Date(tx.purchaseDate!), periodEnd: new Date(tx.expiresDate!) })
      : null;
    if (signal?.aborted) throw unavailableSnapshot();
    return this.recovery.reconcileSubscription({ ...target, snapshot, currentGrant, renewal,
      allowReplacementClaim: apple.verificationMode === 'sandbox',
      priorTransaction: prior.transactionId, planCode: mapping.planCode });
  }

  async processNotification(notification: ResponseBodyV2DecodedPayload): Promise<{ outcome: string }> {
    const signedTransactionInfo = notification.data?.signedTransactionInfo;
    if (!signedTransactionInfo) {
      return { outcome: notification.notificationType === 'TEST' ? 'test_notification' : 'ignored_no_transaction' };
    }

    const providerEnvironment = appleEnvironmentName(notification.data?.environment);
    const verified = await this.appleProvider().verifySignedTransaction(signedTransactionInfo, providerEnvironment);
    const mapping = await this.mappingForTransaction(verified.transaction);
    const tx = verified.transaction;
    if (tx.type === 'Auto-Renewable Subscription' && tx.transactionId && tx.purchaseDate &&
        ['REFUND','REVOKE','REFUND_REVERSED'].includes(notification.notificationType ?? '')) {
      await this.recovery.applyFinancialEvent(chainFor(mapping.productCode,verified),tx.transactionId,tx.purchaseDate,{
        state:notification.notificationType === 'REFUND_REVERSED' ? 'reversed' : 'revoked',
        signedAt:notification.signedDate ?? null,eventId:notification.notificationUUID ?? null});
      return {outcome:'lifecycle_updated'};
    }
    const account = await this.findAccountForNotification(mapping.productCode, verified);
    if (!account) {
      await this.timeline.append({
        productCode: mapping.productCode,
        category: 'webhook',
        eventType: `apple.${notification.notificationType ?? 'UNKNOWN'}.unlinked`,
        provider: 'apple',
        providerResourceId: opaqueAppleResourceId(verified.providerEnvironment, transactionId(verified.transaction)),
        severity: 'warning',
        summary: `Apple ${notification.notificationType ?? 'notification'} received for ${mapping.planCode}, but no Billing account is linked yet.`,
        metadata: { providerEnvironment: verified.providerEnvironment, outcome: 'unlinked' }
      });
      return { outcome: 'ignored_unlinked_account' };
    }

    if (verified.transaction.type === 'Auto-Renewable Subscription') {
      const cutover = await this.recovery.cutover(chainFor(mapping.productCode, verified), Number(account.id));
      if (cutover && (!verified.transaction.purchaseDate || verified.transaction.purchaseDate < cutover.time ||
          (verified.transaction.purchaseDate === cutover.time && verified.transaction.transactionId !== cutover.transaction)))
        {
          if ((notification.notificationType === 'REFUND' || notification.notificationType === 'REVOKE') && verified.transaction.purchaseDate)
            await this.usage.revokeUnspentSubscriptionCredits({productCode:mapping.productCode,billingAccountId:Number(account.id),
              provider:'apple',providerEnvironment:verified.providerEnvironment,
              providerSubscriptionId:verified.transaction.originalTransactionId!,periodKey:new Date(verified.transaction.purchaseDate).toISOString(),
              reason:'Apple revoked an earlier recovered period.'});
          return { outcome: 'ignored_before_recovery' };
        }
    }

    if (notification.notificationType === 'REFUND' || notification.notificationType === 'REVOKE') {
      await this.applyRefundOrRevoke(notification.notificationType, notification.notificationUUID ?? null, verified.transaction, {
        productCode: mapping.productCode,
        planCode: mapping.planCode,
        billingAccountId: Number(account.id),
        providerEnvironment: verified.providerEnvironment
      });
      return { outcome: 'lifecycle_updated' };
    }

    const renewalInfo = notification.data?.signedRenewalInfo
      ? await this.appleProvider().verifySignedRenewalInfo(notification.data.signedRenewalInfo, verified.providerEnvironment)
      : undefined;

    deferUpcomingRenewal(verified);
    const testAuthorization = await this.authorizeTestPurchase(Number(account.id), mapping.productCode, verified, 'notification');

    const result = await this.fulfillKnownTransaction({
      productCode: mapping.productCode,
      billingAccountId: Number(account.id),
      planCode: mapping.planCode,
      verified,
      renewalInfo,
      testAuthorization,
      eventType: `apple.${notification.notificationType ?? 'UNKNOWN'}`
    });
    return { outcome: result.fulfilled ? `${result.status}_mirrored` : 'ignored' };
  }

  approveRecovery(claim: Claim, reviewer: string) {
    return this.recovery.approve(claim, reviewer);
  }

  async requestTestNotification(): Promise<unknown> {
    return this.appleProvider().requestTestNotification();
  }

  async getTestNotificationStatus(token: string): Promise<unknown> {
    return this.appleProvider().getTestNotificationStatus(token);
  }

  private async fulfillKnownTransaction(input: {
    productCode: string;
    billingAccountId: number;
    planCode: string;
    verified: AppleVerifiedTransaction;
    renewalInfo?: JWSRenewalInfoDecodedPayload | undefined;
    testAuthorization: TestPurchaseAuthorizationResult;
    eventType: string;
  }): Promise<AppleTransactionVerifyResponse> {
    applePhase('applePreparationMs');
    const tx = input.verified.transaction;
    const productType = String(tx.type ?? '');
    if (productType === 'Auto-Renewable Subscription') {
      const providerSubscriptionId = tx.originalTransactionId ?? tx.transactionId;
      if (!providerSubscriptionId) badRequest('Apple subscription transaction is missing originalTransactionId.');
      const chain = chainFor(input.productCode, input.verified);
      const cutover = await this.recovery.cutover(chain, input.billingAccountId);
      if (cutover && (!tx.purchaseDate || tx.purchaseDate < cutover.time || (tx.purchaseDate === cutover.time && tx.transactionId !== cutover.transaction)))
        conflict('Historical period predates subscription recovery.', 'apple_historical_period');
      const status = appleSubscriptionStatus(tx);
      const renewalState = await this.renewalState(input.productCode, tx, input.renewalInfo);
      const incomingPeriodEnd = clampPeriodEnd(
        tx.expiresDate ? new Date(tx.expiresDate) : null,
        input.testAuthorization.expiresAt
      );
      const activationTransactionId = transactionId(tx);
      const environmentQualifiedTransactionId = `${input.verified.providerEnvironment}:${activationTransactionId}`;
      const eventOwnershipSuffix = cutover ? ':account:' + input.billingAccountId : '';
      const lifecycleInput: RecoveryActivation['lifecycle'] = {
        subscription: {
          provider: 'apple',
          providerEnvironment: input.verified.providerEnvironment,
          providerSubscriptionId,
          billingAccountId: input.billingAccountId,
          productCode: input.productCode,
          planCode: input.planCode,
          status,
          currentPeriodStart: tx.purchaseDate ? new Date(tx.purchaseDate) : null,
          currentPeriodEnd: incomingPeriodEnd,
          cancelAtPeriodEnd: renewalState.cancelAtPeriodEnd,
          rawProviderStatus: tx.revocationDate ? 'revoked' : status,
          metadata: {
            transaction: tx,
            renewalInfo: input.renewalInfo,
            pendingPlanCode: renewalState.pendingPlanCode,
            pendingProductId: renewalState.pendingProductId,
            pendingEffectiveDate: renewalState.pendingEffectiveDate,
            signedTransactionInfo: input.verified.signedTransactionInfo
          }
        },
        sourceTransactionId: environmentQualifiedTransactionId,
        activationEvent: {
          productCode: input.productCode,
          billingAccountId: input.billingAccountId,
          eventType: 'subscription.activated',
          idempotencyKey: `subscription.activated:apple:${environmentQualifiedTransactionId}${eventOwnershipSuffix}`,
          source: {
            provider: 'apple',
            resourceType: 'transaction',
            resourceId: environmentQualifiedTransactionId
          },
          payload: {
            planCode: input.planCode,
            subscriptionId: providerSubscriptionId,
            activationTransactionId,
            status,
            currentPeriodStart: tx.purchaseDate ? new Date(tx.purchaseDate).toISOString() : null,
            currentPeriodEnd: incomingPeriodEnd?.toISOString() ?? null,
            cancelAtPeriodEnd: renewalState.cancelAtPeriodEnd
          }
        }
      };
      const suppressCurrentAllowance=Boolean(cutover?.suppressCredit && tx.purchaseDate === cutover.time);
      const currentGrant = (status === 'active' || status === 'trialing') && !suppressCurrentAllowance
        ? await this.usage.prepareSubscriptionCredits({productCode:input.productCode,planCode:input.planCode,
          billingAccountId:input.billingAccountId,provider:'apple',providerEnvironment:input.verified.providerEnvironment,
          providerSubscriptionId,periodStart:tx.purchaseDate ? new Date(tx.purchaseDate) : null,periodEnd:incomingPeriodEnd}) : null;
      applePhase('appleTransactionOpenMs');
      const lifecycle = await this.recovery.fulfillSubscription(chain,input.billingAccountId,{
        lifecycle:lifecycleInput,transaction:activationTransactionId,product:tx.productId!,currentGrant,suppressCurrentAllowance,revoked:Boolean(tx.revocationDate),
        ...(tx.signedDate === undefined ? {} : {signedAt:tx.signedDate}),
        authorization:this.subscriptionConsumption(input,providerSubscriptionId,Boolean(cutover))});
      if (lifecycle.activationEventId) {
        applePhase('appleEnqueueMs');
        await this.productEvents.wakeDelivery(lifecycle.activationEventId);
      }
      applePhase('appleTimelineMs');
      await this.timeline.append({
        productCode: input.productCode,
        billingAccountId: input.billingAccountId,
        category: 'subscription',
        eventType: input.eventType,
        provider: 'apple',
        providerResourceId: opaqueAppleResourceId(input.verified.providerEnvironment, providerSubscriptionId),
        summary: `Apple subscription ${lifecycle.status} for ${input.planCode}.`,
        metadata: {
          providerEnvironment: input.verified.providerEnvironment,
          status: lifecycle.status,
          stale: lifecycle.stale,
          activated: lifecycle.activated
        }
      });
      if (lifecycle.subscriptionEntitled && !lifecycle.stale && !lifecycle.renewalIgnored &&
          renewalState.cancelAtPeriodEnd && incomingPeriodEnd) {
        await this.productEvents.publish({
          productCode: input.productCode,
          billingAccountId: input.billingAccountId,
          eventType: 'subscription.cancel_scheduled',
          idempotencyKey: `subscription.cancel_scheduled:apple:${input.verified.providerEnvironment}:${providerSubscriptionId}:${incomingPeriodEnd.toISOString()}${eventOwnershipSuffix}`,
          source: {
            provider: 'apple',
            resourceType: 'subscription',
            resourceId: `${input.verified.providerEnvironment}:${providerSubscriptionId}`
          },
          payload: {
            planCode: input.planCode,
            subscriptionId: providerSubscriptionId,
            currentPeriodEnd: incomingPeriodEnd.toISOString()
          }
        });
      }
      return response(
        input,
        lifecycle.status,
        true,
        undefined,
        providerSubscriptionId,
        undefined,
        lifecycle.subscriptionEntitled);
    }

    applePhase('applePurchaseMs');
    const lifecycle = await this.purchases.fulfillCheckout({
      checkoutId: null,
      purchase: {
        billingAccountId: input.billingAccountId,
        productCode: input.productCode,
        planCode: input.planCode,
        provider: 'apple',
        providerEnvironment: input.verified.providerEnvironment,
        providerCheckoutSessionId: transactionId(tx),
        providerPaymentIntentId: tx.originalTransactionId ?? tx.transactionId ?? null,
        providerChargeId: tx.transactionId ?? null,
        status: tx.revocationDate ? 'refunded' : 'completed',
        priceVariantCode: 'default',
        amount: applePriceToMinorUnits(tx.price),
        currency: tx.currency?.toLowerCase() ?? 'usd',
        metadata: { transaction: tx, signedTransactionInfo: input.verified.signedTransactionInfo }
      },
      payment: { fullyRefunded: Boolean(tx.revocationDate), refundedAmount: tx.revocationDate ? applePriceToMinorUnits(tx.price) ?? 0 : 0 },
      entitlements: !tx.revocationDate && productType !== 'Consumable'
        ? await this.entitlements.list(input.productCode, input.planCode) : [],
      credit: tx.revocationDate ? null : await this.usage.preparePurchaseCredits({
        productCode: input.productCode, planCode: input.planCode, billingAccountId: input.billingAccountId,
        provider: 'apple', providerEnvironment: input.verified.providerEnvironment,
        providerObjectId: transactionId(tx), expiresAt: input.testAuthorization.expiresAt ?? undefined
      })
    });
    const { purchase, creditGrant } = lifecycle;
    if (lifecycle.eventId) {
      applePhase('appleEnqueueMs');
      await this.productEvents.wakeDelivery(lifecycle.eventId);
    }
    if (!lifecycle.fulfilled) return response(input, purchase.status, false, purchase.id);
    applePhase('appleFinalizationMs');
    await this.finalizeTestPurchase(
      input,
      {
        kind: 'purchase',
        internalId: Number(purchase.id),
        providerResourceId: transactionId(tx)
      }
    );

    applePhase('appleTimelineMs');
    await this.timeline.append({
      productCode: input.productCode,
      billingAccountId: input.billingAccountId,
      category: 'purchase',
      eventType: input.eventType,
      provider: 'apple',
      providerResourceId: opaqueAppleResourceId(input.verified.providerEnvironment, transactionId(tx)),
      relatedResourceType: 'purchase',
      relatedResourceId: purchase.id,
      summary: `Apple ${productType || 'purchase'} ${purchase.status} for ${input.planCode}.`,
      metadata: { providerEnvironment: input.verified.providerEnvironment, productType }
    });
    applePhase('appleDeliveryMs');
    if (tx.transactionId && tx.productId && !tx.revocationDate && (productType !== 'Consumable' || creditGrant))
      await this.recovery.recordDelivery(chainFor(input.productCode, input.verified), input.billingAccountId, tx.transactionId, tx.productId);
    return response(
      input,
      purchase.status,
      true,
      purchase.id,
      undefined,
      creditGrant ? toAppleCreditGrantSummary(creditGrant, input.planCode) : undefined);
  }

  private async mappingForTransaction(transaction: JWSTransactionDecodedPayload) {
    const productId = transaction.productId;
    if (!productId) badRequest('Apple transaction is missing productId.');
    const mapping = await this.mappings.findActiveByProviderPrice('apple', productId);
    if (!mapping) {
      this.logger.warn('Apple transaction has no active provider mapping.', { productId });
      notFound(`No active Apple provider mapping exists for product id ${productId}.`);
    }
    return mapping;
  }

  private async mappingForProductId(productId: string) {
    const mapping = await this.mappings.findActiveByProviderPrice('apple', productId);
    return mapping ?? null;
  }

  private async renewalState(
    productCode: string,
    transaction: JWSTransactionDecodedPayload,
    renewalInfo?: JWSRenewalInfoDecodedPayload | undefined
  ): Promise<{
    cancelAtPeriodEnd: boolean;
    pendingPlanCode: string | null;
    pendingProductId: string | null;
    pendingEffectiveDate: string | null;
  }> {
    if (!renewalInfo) {
      return { cancelAtPeriodEnd: false, pendingPlanCode: null, pendingProductId: null, pendingEffectiveDate: null };
    }

    const autoRenewProductId = renewalInfo.autoRenewProductId ?? null;
    const cancelAtPeriodEnd = renewalInfo.autoRenewStatus === 0;
    const pendingProductId = autoRenewProductId && autoRenewProductId !== transaction.productId ? autoRenewProductId : null;
    const pendingMapping = pendingProductId ? await this.mappingForProductId(pendingProductId) : null;
    const pendingPlanCode = pendingMapping?.productCode === productCode ? String(pendingMapping.planCode) : null;
    const pendingEffectiveDate = pendingPlanCode && transaction.expiresDate ? new Date(transaction.expiresDate).toISOString() : null;

    return {
      cancelAtPeriodEnd,
      pendingPlanCode,
      pendingProductId: pendingPlanCode ? pendingProductId : null,
      pendingEffectiveDate
    };
  }

  private async verifyAppleInput(input: AppleTransactionVerifyRequest): Promise<AppleVerifiedTransaction> {
    if (input.signedTransactionInfo) {
      try {
        return await this.appleProvider().verifySignedTransaction(input.signedTransactionInfo);
      } catch (error) {
        this.logger.warn('Apple signed transaction verification failed.', {
          hasSignedTransactionInfo: true,
          hasTransactionId: Boolean(input.transactionId),
          verificationStatus: appleVerificationStatus(error),
          outcome: 'failed',
          ...safeErrorMetadata(error)
        });

        if (error instanceof VerificationException && error.status === VerificationStatus.RETRYABLE_VERIFICATION_FAILURE)
          throw new HttpError(503, 'Apple verification unavailable', 'Try again later.', 'apple_status_unavailable', 5);
        // A supplied JWS is the proof being verified. Falling back to a caller-supplied
        // transaction id after signature, certificate, bundle, or payload failure would
        // turn a failed verification into a different trust path.
        badRequest('Apple transaction could not be verified.');
      }
    }

    try {
      return await this.appleProvider().getTransaction(input.transactionId!);
    } catch (error) {
      this.logger.warn('Apple transaction lookup failed.', {
        hasSignedTransactionInfo: false,
        hasTransactionId: Boolean(input.transactionId),
        verificationStatus: appleVerificationStatus(error),
        outcome: 'failed',
        ...safeErrorMetadata(error)
      });
      throw error;
    }
  }

  private logVerifiedTransaction(message: string, productCode: string, transaction: JWSTransactionDecodedPayload): void {
    this.logger.info(message, {
      productCode,
      productId: transaction.productId,
      type: transaction.type,
      environment: transaction.environment,
      outcome: 'verified'
    });
  }

  private async findAccountForNotification(productCode: string, verified: AppleVerifiedTransaction): Promise<Record<string, unknown> | null> {
    const transaction = verified.transaction;
    const subscriptionId = transaction.originalTransactionId ?? transaction.transactionId;
    if (subscriptionId) {
      const subscription = await this.subscriptions.findByProvider('apple', subscriptionId, verified.providerEnvironment);
      if (subscription?.billingAccountId) return { id: subscription.billingAccountId };
    }
    if (transaction.transactionId) {
      const purchase = await this.purchases.findByProviderSession('apple', transaction.transactionId, verified.providerEnvironment);
      if (purchase) return { id: purchase.billingAccountId };
    }
    if (transaction.appAccountToken) {
      const link = await this.reviewAccess.findAppleAccountByToken({
        bundleId: this.reviewOptions.apple.bundleId,
        providerEnvironment: verified.providerEnvironment,
        appAccountToken: transaction.appAccountToken
      });
      if (link && String(link.product_code) === productCode) return { id: link.billing_account_id };
    }
    return null;
  }

  private async applyRefundOrRevoke(
    eventType: string,
    providerEventId: string | null,
    transaction: JWSTransactionDecodedPayload,
    context: { productCode: string; planCode: string; billingAccountId: number; providerEnvironment: 'production' | 'sandbox' }
  ): Promise<void> {
    const providerObjectId = transaction.transactionId ?? transaction.originalTransactionId ?? `${eventType}:${Date.now()}`;
    const environmentQualifiedProviderObjectId = `${context.providerEnvironment}:${providerObjectId}`;
    if (String(transaction.type ?? '') === 'Auto-Renewable Subscription') {
      await this.subscriptions.applyLifecycleTransition({
        subscription: {
          provider: 'apple',
          providerEnvironment: context.providerEnvironment,
          providerSubscriptionId: transaction.originalTransactionId ?? providerObjectId,
          billingAccountId: context.billingAccountId,
          productCode: context.productCode,
          planCode: context.planCode,
          status: 'canceled',
          currentPeriodStart: transaction.purchaseDate ? new Date(transaction.purchaseDate) : null,
          currentPeriodEnd: transaction.expiresDate ? new Date(transaction.expiresDate) : null,
          cancelAtPeriodEnd: false,
          rawProviderStatus: eventType,
          metadata: { providerEnvironment: context.providerEnvironment, lifecycleType: eventType }
        },
        sourceTransactionId: environmentQualifiedProviderObjectId
      });
      await this.usage.revokeUnspentSubscriptionCredits({
        productCode: context.productCode,
        billingAccountId: context.billingAccountId,
        provider: 'apple',
        providerEnvironment: context.providerEnvironment,
        providerSubscriptionId: transaction.originalTransactionId ?? providerObjectId,
        periodKey: transaction.purchaseDate
          ? new Date(transaction.purchaseDate).toISOString()
          : 'current',
        reason: `Apple ${eventType} revoked this subscription period.`
      });
      await this.timeline.append({
        productCode: context.productCode,
        billingAccountId: context.billingAccountId,
        category: 'refund',
        eventType,
        provider: 'apple',
        providerResourceId: opaqueAppleResourceId(context.providerEnvironment, providerObjectId),
        severity: 'warning',
        summary: `Apple ${eventType.toLowerCase()} canceled subscription access for ${context.planCode}.`,
        metadata: { providerEnvironment: context.providerEnvironment, outcome: 'access_removed' }
      });
      return;
    }

    const purchase = await this.purchases.applyLifecycleEvent({
      provider: 'apple',
      providerEnvironment: context.providerEnvironment,
      providerEventId,
      providerObjectId,
      providerPaymentIntentId: transaction.originalTransactionId ?? transaction.transactionId ?? null,
      providerChargeId: transaction.transactionId ?? null,
      lifecycleType: 'refund',
      eventType,
      status: 'succeeded',
      amount: applePriceToMinorUnits(transaction.price),
      currency: transaction.currency?.toLowerCase() ?? 'usd',
      metadata: { providerEnvironment: context.providerEnvironment, lifecycleType: eventType }
    });
    if (purchase) {
      await this.grants.markForPurchase({ purchaseId: purchase.id, status: 'manual_review', reason: `Apple ${eventType}` });
      await this.timeline.append({
        productCode: purchase.productCode,
        billingAccountId: purchase.billingAccountId,
        externalAccountId: purchase.externalAccountId ?? undefined,
        category: 'refund',
        eventType,
        provider: 'apple',
        providerResourceId: opaqueAppleResourceId(context.providerEnvironment, providerObjectId),
        severity: 'warning',
        summary: `Apple ${eventType.toLowerCase()} received for ${purchase.planCode}.`,
        metadata: { providerEnvironment: context.providerEnvironment, outcome: 'access_removed' }
      });
    }
  }

  private async assertDirectPurchaseBinding(
    billingAccountId: number,
    verified: AppleVerifiedTransaction
  ): Promise<void> {
    const token = verified.transaction.appAccountToken;
    if (!token) return; // Compatibility path for already-released tokenless clients.
    const link = await this.reviewAccess.findAppleAccountByToken({
      bundleId: this.reviewOptions.apple.bundleId,
      providerEnvironment: verified.providerEnvironment,
      appAccountToken: token
    });
    if (!link || Number(link.billing_account_id) !== billingAccountId) {
      badRequest('Apple transaction is not bound to the authenticated Billing account.', 'apple_account_binding_mismatch');
    }
  }

  private async authorizeTestPurchase(
    billingAccountId: number,
    productCode: string,
    verified: AppleVerifiedTransaction,
    source: 'direct' | 'notification' | 'recovery' | 'settlement'
  ) {
    const transaction = verified.transaction;
    const productId = transaction.productId;
    if (!productId) badRequest('Apple transaction is missing productId.');
    const purchaseKind = String(transaction.type ?? '') === 'Auto-Renewable Subscription'
      ? 'subscription' as const
      : 'consumable' as const;
    const providerResourceId = purchaseKind === 'subscription'
      ? transaction.originalTransactionId ?? transactionId(transaction)
      : transactionId(transaction);
    const recovered = purchaseKind === 'subscription' && (source === 'recovery' || await this.recovery.cutover(chainFor(productCode, verified), billingAccountId));
    const providerTransactionKey = opaqueAppleResourceId(verified.providerEnvironment, recovered ? providerResourceId + ':account:' + billingAccountId : providerResourceId);
    // Only an isolated Sandbox deployment can select a replacement permission.
    // Exclude App Review (dual), live payments, ownership transfers and consumables.
    const sandboxPeriod = verified.providerEnvironment === 'sandbox' && purchaseKind === 'subscription' && !recovered &&
      (source === 'direct' || source === 'notification') && this.reviewOptions.apple.verificationMode === 'sandbox' &&
      this.reviewOptions.testPurchaseAuthorizationMode === 'enforce' &&
      transaction.transactionId && transaction.originalTransactionId && transaction.purchaseDate && transaction.expiresDate &&
      transaction.inAppOwnershipType === 'PURCHASED' && !transaction.isUpgraded && !transaction.revocationDate &&
      (transaction.transactionReason === 'PURCHASE' || transaction.transactionReason === 'RENEWAL')
      ? {
          start: transaction.purchaseDate,
          end: transaction.expiresDate,
          transactionKey: opaqueAppleResourceId('sandbox', transaction.transactionId),
          renewal: transaction.transactionReason === 'RENEWAL',
          // Direct verification already matched the signed account token and chain owner.
          canStartNewPurchase: source === 'direct' && Boolean(transaction.appAccountToken) &&
            transaction.transactionReason === 'PURCHASE' && transaction.transactionId !== transaction.originalTransactionId
        } : undefined;
    return this.testPurchases.authorize({
      billingAccountId,
      productCode,
      provider: 'apple',
      providerEnvironment: verified.providerEnvironment,
      providerProductId: productId,
      purchaseKind,
      providerTransactionKey,
      ...(sandboxPeriod ? { appleSandboxPeriod: sandboxPeriod } : {})
    });
  }

  private subscriptionConsumption(input: {productCode:string;billingAccountId:number;
    verified:AppleVerifiedTransaction;testAuthorization:TestPurchaseAuthorizationResult},
    resource: string, recovered: boolean): RecoveryActivation['authorization'] {
    const consumption = input.testAuthorization;
    if (!consumption.authorized || consumption.consumptionId === null || consumption.consumptionId === undefined ||
        input.verified.providerEnvironment === 'production') return null;
    return {consumptionId:consumption.consumptionId,billingAccountId:input.billingAccountId,productCode:input.productCode,
      provider:'apple',providerEnvironment:input.verified.providerEnvironment,providerProductId:input.verified.transaction.productId!,
      purchaseKind:'subscription',providerTransactionKey:consumption.replacementTransactionKey ?? opaqueAppleResourceId(input.verified.providerEnvironment,
        recovered ? resource+':account:'+input.billingAccountId : resource)};
  }

  private async finalizeTestPurchase(
    input: {
      productCode: string;
      billingAccountId: number;
      verified: AppleVerifiedTransaction;
      testAuthorization: TestPurchaseAuthorizationResult;
    },
    fulfillment: TestPurchaseFulfillmentReference
  ): Promise<void> {
    const transaction = input.verified.transaction;
    const providerProductId = transaction.productId;
    if (!providerProductId) badRequest('Apple transaction is missing productId.');
    const purchaseKind = fulfillment.kind === 'subscription' ? 'subscription' as const : 'consumable' as const;
    const recovered = purchaseKind === 'subscription' && await this.recovery.cutover(chainFor(input.productCode, input.verified), input.billingAccountId);
    const providerResourceId = recovered ? fulfillment.providerResourceId + ':account:' + input.billingAccountId : fulfillment.providerResourceId;
    await this.testPurchases.finalize({
      authorization: input.testAuthorization,
      billingAccountId: input.billingAccountId,
      productCode: input.productCode,
      provider: 'apple',
      providerEnvironment: input.verified.providerEnvironment,
      providerProductId,
      purchaseKind,
      providerTransactionKey: opaqueAppleResourceId(input.verified.providerEnvironment, providerResourceId),
      fulfillment
    });
  }

  private appleProvider(): AppleTransactionVerifier {
    return this.providers.getProvider('apple') as unknown as AppleTransactionVerifier;
  }
}

function unavailableSnapshot() {
  return new HttpError(503, 'Apple status unavailable', 'Retry subscription status later.', 'apple_status_unavailable', 5);
}

// The SDK may finish verification after the deadline. Only race that read,
// never a transaction or a continuation that could mutate a subscription.
async function readAppleSnapshot(provider: AppleTransactionVerifier, target: AppleStatusTarget, signal?: AbortSignal) {
  if (signal?.aborted) throw unavailableSnapshot();
  let cancel!: () => void;
  const unavailable = new Promise<never>((_, reject) => { cancel = () => reject(unavailableSnapshot()); });
  const timer = setTimeout(cancel, 15_000);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([provider.subscriptionSnapshot(target.chainId, target.environment), unavailable]);
  } catch (error) {
    if (error instanceof MissingSandboxChain && target.environment === 'sandbox') return null;
    throw unavailableSnapshot();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

// A future period must not replace the current refund target or issue its
// allowance early. Sandbox has a separate permission and continuity check.
function deferUpcomingRenewal(verified: AppleVerifiedTransaction) {
  const tx = verified.transaction;
  if (verified.providerEnvironment !== 'production' || tx.type !== 'Auto-Renewable Subscription' ||
      tx.transactionReason !== 'RENEWAL' || tx.revocationDate ||
      !tx.transactionId || !tx.originalTransactionId || !tx.purchaseDate || !tx.expiresDate ||
      !Number.isSafeInteger(tx.purchaseDate) || !Number.isSafeInteger(tx.expiresDate) ||
      tx.expiresDate <= tx.purchaseDate) return;
  const delay = tx.purchaseDate - Date.now();
  if (delay > 0) throw new AppleRenewalPending(delay);
}

function chainFor(productCode: string, verified: AppleVerifiedTransaction): Chain {
  return { productCode, environment: verified.providerEnvironment, chainId: verified.transaction.originalTransactionId ?? transactionId(verified.transaction) };
}

function response(
  input: { productCode: string; planCode: string; verified: AppleVerifiedTransaction },
  status: string,
  fulfilled: boolean,
  purchaseId?: number,
  subscriptionId?: string,
  creditGrant?: CheckoutCreditGrantSummary,
  subscriptionEntitled: boolean | null = null
): AppleTransactionVerifyResponse {
  const tx = input.verified.transaction;
  return {
    provider: 'apple',
    productCode: input.productCode,
    planCode: input.planCode,
    status,
    fulfilled,
    purchaseId,
    subscriptionId,
    transactionId: transactionId(tx),
    originalTransactionId: tx.originalTransactionId ?? null,
    productId: tx.productId ?? '',
    subscriptionEntitled,
    ...(creditGrant ? { creditGrant } : {})
  };
}

function toAppleCreditGrantSummary(grant: UsageCreditGrantDto, planCode: string): CheckoutCreditGrantSummary {
  return {
    id: grant.id,
    productCode: grant.productCode,
    planCode,
    meterCode: grant.meterCode,
    grantType: grant.grantType,
    creditsGranted: grant.originalAmount,
    creditsRemaining: grant.remainingAmount,
    sourceProvider: grant.sourceProvider,
    sourceType: grant.sourceType,
    sourceId: grant.sourceId,
    createdAt: grant.createdAt
  };
}

function appleVerificationStatus(error: unknown): string {
  if (error instanceof VerificationException) {
    return VerificationStatus[error.status] ?? 'verification_failed';
  }
  return 'verification_failed';
}

function transactionId(transaction: JWSTransactionDecodedPayload): string {
  const id = transaction.transactionId ?? transaction.originalTransactionId;
  if (!id) badRequest('Apple transaction is missing transaction identifiers.');
  return id;
}

function appleSubscriptionStatus(transaction: JWSTransactionDecodedPayload): SubscriptionStatus {
  if (transaction.revocationDate) return 'canceled';
  if (transaction.expiresDate && transaction.expiresDate <= Date.now()) return 'canceled';
  return 'active';
}

function applePriceToMinorUnits(price: number | undefined): number | null {
  if (price === undefined || price === null) return null;
  // Apple reports price in milliunits. Billing stores minor currency units.
  return Math.round(price / 10);
}

function opaqueAppleResourceId(providerEnvironment: 'production' | 'sandbox', providerResourceId: string): string {
  return createHash('sha256')
    .update(`apple:${providerEnvironment}:${providerResourceId}`)
    .digest('hex');
}

function appleEnvironmentName(value: unknown): 'production' | 'sandbox' {
  const normalized = String(value ?? '').toLowerCase();
  if (normalized === 'production') return 'production';
  if (normalized === 'sandbox') return 'sandbox';
  badRequest('Apple notification contains an unsupported environment.');
}

function clampPeriodEnd(providerPeriodEnd: Date | null, authorizationExpiresAt: Date | null): Date | null {
  if (!authorizationExpiresAt) return providerPeriodEnd;
  if (!providerPeriodEnd) return authorizationExpiresAt;
  return providerPeriodEnd.getTime() <= authorizationExpiresAt.getTime()
    ? providerPeriodEnd
    : authorizationExpiresAt;
}
interface AppleVerifiedTransaction {
  transaction: JWSTransactionDecodedPayload;
  signedTransactionInfo: string;
  providerEnvironment: 'production' | 'sandbox';
}

interface AppleTransactionVerifier {
  subscriptionSnapshot(chainId: string, environment: Chain['environment']): Promise<AppleSubscriptionSnapshot>;
  recoveryPeriods(verified: AppleVerifiedTransaction, deletedAt: number | null): Promise<RecoveryPeriod[]>;
  currentSubscription(chainId: string, environment: Chain['environment']): Promise<{ status: number; verified: AppleVerifiedTransaction }>;
  setSubscriptionToken(chainId: string, environment: Chain['environment'], token: string): Promise<void>;
  verifySignedTransaction(signedTransactionInfo: string, expectedEnvironment?: 'production' | 'sandbox'): Promise<AppleVerifiedTransaction>;
  getTransaction(transactionId: string): Promise<AppleVerifiedTransaction>;
  verifySignedRenewalInfo(signedRenewalInfo: string, expectedEnvironment?: 'production' | 'sandbox'): Promise<JWSRenewalInfoDecodedPayload>;
  requestTestNotification(): Promise<unknown>;
  getTestNotificationStatus(token: string): Promise<unknown>;
}
