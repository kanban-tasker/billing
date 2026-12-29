import type {
  CheckoutCreditGrantSummary,
  GooglePlayCatalogResponse,
  GooglePlayPurchaseContextRequest,
  GooglePlayPurchaseContextResponse,
  GooglePlayPurchaseVerifyRequest,
  GooglePlayPurchaseVerifyResponse,
  ProviderPriceMappingDto,
  PurchaseStatus,
  SubscriptionStatus,
  UsageCreditGrantDto
} from '@billing/types';
import { createHash } from 'node:crypto';
import type { TimelineEventInput } from '../../timeline/application/TimelineDtos.js';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { badRequest, conflict, notFound, serviceUnavailable } from '../../../http/errors.js';
import type { BillingAccountRepository } from '../../accounts/domain/BillingAccountRepository.js';
import { BillingApplicationService } from '../../internal/application/BillingApplicationService.js';
import type { JobQueue } from '../../jobs/domain/JobQueue.js';
import { ProductEventService } from '../../product-events/application/ProductEventService.js';
import type { ProviderPriceRepository } from '../../provider-mappings/domain/ProviderPriceRepository.js';
import type { PurchaseRepository } from '../../purchases/domain/PurchaseRepository.js';
import type { SubscriptionRepository } from '../../subscriptions/domain/SubscriptionRepository.js';
import { ConflictingActiveSubscriptionError } from '../../subscriptions/domain/SubscriptionRepository.js';
import { TimelineService } from '../../timeline/application/TimelineService.js';
import { UsageService } from '../../usage/application/UsageService.js';
import { TestPurchaseAuthorizationService } from '../../review-access/application/TestPurchaseAuthorizationService.js';
import type { TestPurchaseAuthorizationResult } from '../../review-access/application/ReviewAccessDtos.js';
import type {
  GooglePlayFinalizationStatus,
  GooglePlayPurchaseTokenRecord,
  GooglePlayPurchaseTokenRepository
} from '../domain/GooglePlayPurchaseTokenRepository.js';
import type {
  GooglePlayProductType,
  GooglePlayPublisher,
  GooglePlayPurchaseSnapshot
} from '../domain/GooglePlayPublisher.js';
import { requireSubscriptionOrder } from '../domain/GooglePlayPublisher.js';
import type { GooglePlayOptions } from '../domain/GooglePlayOptions.js';
import type { GooglePlayTokenHasher } from '../domain/GooglePlayTokenHasher.js';

@injectable()
export class GooglePlayPurchaseService {
  constructor(
    @inject(TYPES.AccountRepository) private readonly accounts: BillingAccountRepository,
    @inject(TYPES.ProviderMappingRepository) private readonly mappings: ProviderPriceRepository,
    @inject(TYPES.GooglePlayPurchaseTokenRepository) private readonly tokens: GooglePlayPurchaseTokenRepository,
    @inject(TYPES.GooglePlayTokenHasher) private readonly hasher: GooglePlayTokenHasher,
    @inject(TYPES.GooglePlayPublisher) private readonly publisher: GooglePlayPublisher,
    @inject(TYPES.BillingApplicationService) private readonly billing: BillingApplicationService,
    @inject(TYPES.SubscriptionRepository) private readonly subscriptions: SubscriptionRepository,
    @inject(TYPES.PurchaseRepository) private readonly purchases: PurchaseRepository,
    @inject(TYPES.UsageService) private readonly usage: UsageService,
    @inject(TYPES.ProductEventService) private readonly productEvents: ProductEventService,
    @inject(TYPES.TimelineService) private readonly timeline: TimelineService,
    @inject(TYPES.JobQueue) private readonly jobs: JobQueue,
    @inject(TYPES.TestPurchaseAuthorizationService)
    private readonly testPurchaseAuthorization: TestPurchaseAuthorizationService,
    @inject(TYPES.GooglePlayOptions) private readonly options: GooglePlayOptions
  ) {}

  async catalog(productCode: string): Promise<GooglePlayCatalogResponse> {
    this.requireEnabled();
    const packageName = this.options.packageName;
    const mappings = await this.mappings.listActiveByProduct(productCode);
    return {
      packageName,
      items: mappings.flatMap((mapping) => {
        const metadata = playMetadata(mapping);
        if (mapping.provider !== 'google_play' || metadata.packageName !== packageName || !metadata.productType)
          return [];
        return [
          {
            planCode: mapping.planCode,
            productId: mapping.providerProductId ?? productIdFromSyntheticPrice(mapping.providerPriceId),
            productType: metadata.productType,
            basePlanId: metadata.basePlanId,
            creditAmount: metadata.creditAmount
          }
        ];
      })
    };
  }

  async purchaseContext(
    productCode: string,
    input: GooglePlayPurchaseContextRequest
  ): Promise<GooglePlayPurchaseContextResponse> {
    this.requireEnabled();
    const account = await this.findOrCreateActiveAccount({
      productCode,
      accountId: input.accountId,
      accountType: input.accountType
    });
    const link = await this.tokens.getOrCreateAccountLink({
      billingAccountId: Number(account.id),
      productCode,
      packageName: this.options.packageName
    });
    return { obfuscatedAccountId: link.obfuscatedAccountId };
  }

  async verify(productCode: string, input: GooglePlayPurchaseVerifyRequest): Promise<GooglePlayPurchaseVerifyResponse> {
    this.requireEnabled();
    await this.assertExternalAccountActive(productCode, input.accountId);
    const packageName = this.options.packageName;
    const publisherSnapshot = await this.publisher.getPurchase({
      packageName,
      productId: input.productId,
      productType: input.productType,
      purchaseToken: input.purchaseToken
    });
    const record = await this.tokens.storeToken({
      purchaseToken: input.purchaseToken,
      packageName,
      productId: publisherSnapshot.productId,
      productType: publisherSnapshot.productType
    });
    this.assertNotQuarantined(record);
    return this.tokens.runWithOperationLock(record.purchaseTokenHash, async () => {
      const freshSnapshot = await this.publisher.getPurchase({
        packageName,
        productId: input.productId,
        productType: input.productType,
        purchaseToken: input.purchaseToken
      });
      const current = await this.tokens.findByHash(record.purchaseTokenHash);
      this.assertNotQuarantined(current);
      const snapshot = this.applyVoidedInvariant(current, freshSnapshot);
      validateFulfillmentSnapshot(snapshot);
      const mapping = await this.mappingForSnapshot(productCode, snapshot);
      const account = await this.findOrCreateActiveAccount({
        productCode,
        accountId: input.accountId,
        accountType: input.accountType,
        email: input.email,
        displayName: input.displayName
      });
      const billingAccountId = Number(account.id);
      await this.assertAccountBinding(billingAccountId, productCode, snapshot);
      const hashes = await this.verificationHashes(current ?? record, snapshot);
      await this.validateLinkedPurchase(record.purchaseTokenHash, billingAccountId, hashes.linkedPurchaseTokenHash);
      const testAuthorization = await this.authorizeTestPurchase(
        billingAccountId,
        productCode,
        record.purchaseTokenHash,
        snapshot
      );
      const finalizationStatus = finalizationFor(snapshot);
      const bound = await this.tokens.bindVerified({
        purchaseTokenHash: record.purchaseTokenHash,
        billingAccountId,
        productCode,
        snapshot,
        ...hashes,
        finalizationStatus: 'not_required'
      });
      await this.assertSafeConsumableRecovery(bound, snapshot);
      const result = await this.fulfillAndArmFinalization(
        bound,
        mapping,
        snapshot,
        finalizationStatus,
        testAuthorization
      );
      await this.tokens.clearReconciliationFailure(bound.purchaseTokenHash, nextSubscriptionCheck(snapshot));
      return { ...result, finalizationStatus };
    }, 'verification');
  }

  async reconcileToken(purchaseTokenHash: string): Promise<boolean> {
    this.requireEnabled();
    if (!(await this.tokens.findByHash(purchaseTokenHash))) return false;
    return this.withTokenOperation(purchaseTokenHash, () => this.reconcileTokenLocked(purchaseTokenHash));
  }

  private async reconcileTokenLocked(purchaseTokenHash: string): Promise<boolean> {
    const record = await this.tokens.findByHash(purchaseTokenHash);
    if (!record) return false;
    this.assertNotQuarantined(record);
    const purchaseToken = await this.tokens.readPurchaseToken(purchaseTokenHash);
    const publisherSnapshot = await this.publisher.getPurchase({
      packageName: record.packageName,
      productId: record.productId,
      productType: record.productType,
      purchaseToken
    });
    const snapshot = this.applyVoidedInvariant(record, publisherSnapshot);
    validateFulfillmentSnapshot(snapshot);
    const mapping = await this.mappingForSnapshot(record.productCode, snapshot);
    const account = await this.resolveAccount(record, snapshot);
    const hashes = await this.verificationHashes(record, snapshot);
    if (!account) {
      await this.tokens.updateVerification({
        purchaseTokenHash,
        snapshot,
        ...hashes,
        finalizationStatus: 'not_required'
      });
      await this.tokens.clearReconciliationFailure(purchaseTokenHash);
      return false;
    }
    if (await this.isDeletedAccount(account.billingAccountId)) {
      const finalizationStatus = deletedAccountFinalization(record, snapshot);
      await this.tokens.updateVerification({
        purchaseTokenHash,
        snapshot,
        ...hashes,
        finalizationStatus
      });
      await this.tokens.clearReconciliationFailure(purchaseTokenHash);
      await this.queueFinalization(purchaseTokenHash, finalizationStatus);
      return true;
    }
    await this.assertAccountBinding(account.billingAccountId, account.productCode, snapshot);
    await this.validateLinkedPurchase(record.purchaseTokenHash, account.billingAccountId, hashes.linkedPurchaseTokenHash);
    const testAuthorization = await this.authorizeTestPurchase(
      account.billingAccountId,
      account.productCode,
      record.purchaseTokenHash,
      snapshot
    );
    const finalizationStatus = finalizationFor(snapshot);
    const bound =
      record.billingAccountId === null
        ? await this.tokens.bindVerified({
            purchaseTokenHash,
            billingAccountId: account.billingAccountId,
            productCode: account.productCode,
            snapshot,
            ...hashes,
            finalizationStatus: 'not_required'
          })
        : await this.tokens.updateVerification({
            purchaseTokenHash,
            snapshot,
            ...hashes,
            finalizationStatus: 'not_required'
          });
    await this.assertSafeConsumableRecovery(bound, snapshot);
    await this.fulfillAndArmFinalization(bound, mapping, snapshot, finalizationStatus, testAuthorization);
    await this.tokens.clearReconciliationFailure(bound.purchaseTokenHash, nextSubscriptionCheck(snapshot));
    return true;
  }

  private assertNotQuarantined(record: GooglePlayPurchaseTokenRecord | null): void {
    if (record?.reconciliationStatus !== 'quarantined') return;
    conflict(
      'This Google Play purchase requires support before it can be delivered.',
      'google_play_purchase_quarantined'
    );
  }

  private async assertSafeConsumableRecovery(
    record: GooglePlayPurchaseTokenRecord,
    snapshot: GooglePlayPurchaseSnapshot
  ): Promise<void> {
    if (
      snapshot.productType !== 'one_time' ||
      snapshot.consumptionState !== 'completed' ||
      record.fulfillmentStatus === 'completed'
    ) {
      return;
    }
    const existingPurchase = await this.purchases.findByProviderSession(
      'google_play',
      record.purchaseTokenHash,
      snapshot.providerEnvironment
    );
    if (existingPurchase) return;
    await this.tokens.quarantine(record.purchaseTokenHash, 'google_play_consumed_without_fulfillment_evidence');
    conflict(
      'This Google Play purchase was previously consumed but has no safe fulfillment evidence. Contact support.',
      'google_play_purchase_quarantined'
    );
  }

  async finalize(purchaseTokenHash: string): Promise<void> {
    if (!(await this.tokens.findByHash(purchaseTokenHash))) return;
    await this.withTokenOperation(purchaseTokenHash, () => this.finalizeLocked(purchaseTokenHash));
  }

  private async finalizeLocked(purchaseTokenHash: string): Promise<void> {
    const record = await this.tokens.findByHash(purchaseTokenHash);
    if (!record || record.finalizationStatus === 'completed' || record.finalizationStatus === 'not_required') return;
    if (record.voidedAt || record.fulfillmentStatus !== 'completed') return;
    if (!record.productId || !record.productType) {
      conflict('Google Play purchase identity is incomplete.', 'google_play_token_identity_incomplete');
    }
    const purchaseToken = await this.tokens.readPurchaseToken(purchaseTokenHash);
    try {
      const snapshot = await this.publisher.getPurchase({
        packageName: record.packageName,
        productId: record.productId,
        productType: record.productType,
        purchaseToken
      });
      const completed =
        record.productType === 'subscription'
          ? snapshot.acknowledgementState === 'completed'
          : snapshot.consumptionState === 'completed';
      if (completed) {
        await this.tokens.updateFinalization({
          purchaseTokenHash,
          status: 'completed',
          acknowledgementState: snapshot.acknowledgementState,
          consumptionState: snapshot.consumptionState
        });
        return;
      }
      if (
        snapshot.purchaseState === 'pending' ||
        snapshot.purchaseState === 'revoked' ||
        (record.productType === 'one_time' && snapshot.purchaseState !== 'active')
      ) {
        conflict('Google Play purchase is no longer eligible for finalization.', 'google_play_finalization_ineligible');
      }
      if (record.productType === 'subscription') {
        await this.publisher.acknowledgeSubscription({
          packageName: record.packageName,
          productId: record.productId,
          purchaseToken
        });
        await this.tokens.updateFinalization({
          purchaseTokenHash,
          status: 'completed',
          acknowledgementState: 'completed'
        });
      } else {
        await this.publisher.consumeProduct({
          packageName: record.packageName,
          productId: record.productId,
          purchaseToken
        });
        await this.tokens.updateFinalization({ purchaseTokenHash, status: 'completed', consumptionState: 'completed' });
      }
    } catch (error) {
      await this.tokens.updateFinalization({
        purchaseTokenHash,
        status: 'failed',
        errorCode: safePublisherCode(error)
      });
      throw error;
    }
  }

  private async fulfill(
    record: GooglePlayPurchaseTokenRecord,
    mapping: ProviderPriceMappingDto,
    snapshot: GooglePlayPurchaseSnapshot,
    testAuthorization: TestPurchaseAuthorizationResult
  ): Promise<GooglePlayPurchaseVerifyResponse> {
    if (!record.productCode || record.billingAccountId === null)
      throw new Error('Verified Google Play purchase is not bound to an account.');
    if (snapshot.productType === 'subscription') {
      return this.fulfillSubscription(record, mapping, snapshot, testAuthorization);
    }
    return this.fulfillOneTime(record, mapping, snapshot, testAuthorization);
  }

  private async fulfillAndArmFinalization(
    record: GooglePlayPurchaseTokenRecord,
    mapping: ProviderPriceMappingDto,
    snapshot: GooglePlayPurchaseSnapshot,
    finalizationStatus: GooglePlayFinalizationStatus,
    testAuthorization: TestPurchaseAuthorizationResult
  ): Promise<GooglePlayPurchaseVerifyResponse> {
    let result: GooglePlayPurchaseVerifyResponse;
    try {
      result = await this.fulfill(record, mapping, snapshot, testAuthorization);
    } catch (error) {
      await this.tokens.markFulfillmentFailed(record.purchaseTokenHash, safePublisherCode(error));
      throw error;
    }
    const armed = await this.tokens.markFulfilled(record.purchaseTokenHash, finalizationStatus);
    if (!armed) {
      if (snapshot.productType === 'subscription' && snapshot.purchaseState === 'revoked') {
        return result;
      }
      conflict('This Google Play purchase was voided before fulfillment completed.', 'google_play_purchase_voided');
    }
    await this.queueFinalization(record.purchaseTokenHash, finalizationStatus);
    return result;
  }

  private async fulfillSubscription(
    record: GooglePlayPurchaseTokenRecord,
    mapping: ProviderPriceMappingDto,
    snapshot: GooglePlayPurchaseSnapshot,
    testAuthorization: TestPurchaseAuthorizationResult
  ): Promise<GooglePlayPurchaseVerifyResponse> {
    await this.assertSubscriptionAvailable(record, snapshot);
    const status = googlePlaySubscriptionStatus(snapshot);
    const effectivePeriodEnd = clampToAuthorizationExpiry(snapshot.expiryTime, testAuthorization.expiresAt);
    try {
      await this.billing.upsertSubscriptionFromProvider({
        provider: 'google_play',
        providerEnvironment: snapshot.providerEnvironment,
        providerSubscriptionId: record.purchaseTokenHash,
        billingAccountId: record.billingAccountId!,
        productCode: record.productCode!,
        planCode: mapping.planCode,
        status,
        currentPeriodStart: snapshot.purchaseTime,
        currentPeriodEnd: effectivePeriodEnd,
        currentPeriodKey: record.latestOrderIdHash ?? effectivePeriodEnd?.toISOString() ?? record.purchaseTokenHash,
        cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd || isFutureCanceled(snapshot),
        rawProviderStatus: snapshot.rawProviderStatus,
        metadata: sanitizedMetadata(snapshot),
        lifecycleSourceResourceId: record.latestOrderIdHash ?? record.purchaseTokenHash,
        lifecycleSourceResourceType: 'google_play_purchase',
        ...(record.linkedPurchaseTokenHash ? { replacesProviderSubscriptionId: record.linkedPurchaseTokenHash } : {}),
        authoritative: true
      });
    } catch (error) {
      if (error instanceof ConflictingActiveSubscriptionError) {
        conflict(error.message, 'google_play_subscription_conflict');
      }
      throw error;
    }
    const persistedSubscription = await this.subscriptions.findByProvider(
      'google_play',
      record.purchaseTokenHash,
      snapshot.providerEnvironment
    );
    if (!persistedSubscription) {
      throw new Error('Persisted Google Play subscription could not be resolved after fulfillment.');
    }
    await this.testPurchaseAuthorization.finalize({
      authorization: testAuthorization,
      billingAccountId: record.billingAccountId!,
      productCode: record.productCode!,
      provider: 'google_play',
      providerEnvironment: snapshot.providerEnvironment,
      providerProductId: snapshot.productId,
      purchaseKind: 'subscription',
      providerTransactionKey: record.purchaseTokenHash,
      fulfillment: {
        kind: 'subscription',
        internalId: Number(persistedSubscription.id),
        providerResourceId: record.purchaseTokenHash
      }
    });
    const subscriptionEntitled = status === 'active' || status === 'trialing';
    await this.reportChange(record, [
      mapping.planCode, status, snapshot.rawProviderStatus,
      record.latestOrderIdHash ?? effectivePeriodEnd?.toISOString() ?? record.purchaseTokenHash,
      effectivePeriodEnd?.toISOString(), snapshot.cancelAtPeriodEnd || isFutureCanceled(snapshot)
    ], {
      productCode: record.productCode!,
      billingAccountId: record.billingAccountId!,
      category: 'subscription',
      eventType: 'google_play.subscription.verified',
      provider: 'google_play',
      providerResourceId: record.purchaseTokenHash,
      summary: `Google Play subscription ${status} for ${mapping.planCode}.`,
      metadata: sanitizedMetadata(snapshot)
    });
    return response(record, mapping, snapshot, status, subscriptionEntitled, {
      subscriptionId: record.purchaseTokenHash
    });
  }

  private async fulfillOneTime(
    record: GooglePlayPurchaseTokenRecord,
    mapping: ProviderPriceMappingDto,
    snapshot: GooglePlayPurchaseSnapshot,
    testAuthorization: TestPurchaseAuthorizationResult
  ): Promise<GooglePlayPurchaseVerifyResponse> {
    const status = purchaseStatus(snapshot);
    if (status !== 'completed') return response(record, mapping, snapshot, status, false);
    const expectedCredits = playMetadata(mapping).creditAmount;
    const configuredCredits = await this.usage.configuredPurchaseCreditAmount(record.productCode!, mapping.planCode);
    if (expectedCredits === null || configuredCredits !== expectedCredits) {
      conflict(
        'Google Play credit-pack mapping does not match the configured plan entitlement.',
        'google_play_credit_grant_mismatch'
      );
    }
    const lifecycle = await this.purchases.fulfillCheckout({
      checkoutId: null,
      purchase: {
        billingAccountId: record.billingAccountId!,
        productCode: record.productCode!,
        planCode: mapping.planCode,
        provider: 'google_play',
        providerEnvironment: snapshot.providerEnvironment,
        providerCheckoutSessionId: record.purchaseTokenHash,
        providerPaymentIntentId: record.latestOrderIdHash,
        providerChargeId: null,
        status,
        priceVariantCode: mapping.priceVariantCode,
        amount: mapping.unitAmount,
        currency: mapping.currency,
        metadata: sanitizedMetadata(snapshot)
      },
      payment: {},
      entitlements: [],
      credit: await this.usage.preparePurchaseCredits({
        productCode: record.productCode!,
        planCode: mapping.planCode,
        billingAccountId: record.billingAccountId!,
        provider: 'google_play',
        providerEnvironment: snapshot.providerEnvironment,
        providerObjectId: record.purchaseTokenHash,
        ...(snapshot.providerEnvironment === 'test' && testAuthorization.expiresAt
          ? { expiresAt: testAuthorization.expiresAt }
          : {})
      })
    });
    const { purchase, creditGrant } = lifecycle;
    if (lifecycle.eventId) await this.productEvents.wakeDelivery(lifecycle.eventId);
    if (!lifecycle.fulfilled)
      return response(record, mapping, snapshot, purchase.status, false, { purchaseId: purchase.id });
    if (!creditGrant || creditGrant.originalAmount !== expectedCredits) {
      conflict(
        'Google Play credit-pack fulfillment does not match the configured catalog amount.',
        'google_play_credit_grant_mismatch'
      );
    }
    await this.testPurchaseAuthorization.finalize({
      authorization: testAuthorization,
      billingAccountId: record.billingAccountId!,
      productCode: record.productCode!,
      provider: 'google_play',
      providerEnvironment: snapshot.providerEnvironment,
      providerProductId: snapshot.productId,
      purchaseKind: 'consumable',
      providerTransactionKey: record.purchaseTokenHash,
      fulfillment: {
        kind: 'purchase',
        internalId: Number(purchase.id),
        providerResourceId: record.purchaseTokenHash
      }
    });
    await this.reportChange(record, [mapping.planCode, purchase.id, status], {
      productCode: record.productCode!,
      billingAccountId: record.billingAccountId!,
      category: 'purchase',
      eventType: 'google_play.purchase.verified',
      provider: 'google_play',
      providerResourceId: record.purchaseTokenHash,
      relatedResourceType: 'purchase',
      relatedResourceId: purchase.id,
      summary: `Google Play purchase completed for ${mapping.planCode}.`,
      metadata: sanitizedMetadata(snapshot)
    });
    return response(record, mapping, snapshot, status, true, {
      purchaseId: purchase.id,
      creditGrant: toCreditGrantSummary(creditGrant, mapping.planCode)
    });
  }

  private async reportChange(
    record: GooglePlayPurchaseTokenRecord,
    fields: unknown[],
    event: TimelineEventInput
  ): Promise<void> {
    const state = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
    if (record.reportedState === state) return;
    const revision = record.reportedRevision + 1;
    // The token lease serializes both entry points. A replay after an interrupted append uses the same key.
    await this.timeline.append({ ...event, deduplicationKey: `google-play:${record.id}:${revision}:${state}` });
    await this.tokens.markActivityReported(record.purchaseTokenHash, state, revision);
  }

  private authorizeTestPurchase(
    billingAccountId: number,
    productCode: string,
    providerTransactionKey: string,
    snapshot: GooglePlayPurchaseSnapshot
  ): Promise<TestPurchaseAuthorizationResult> {
    return this.testPurchaseAuthorization.authorize({
      billingAccountId,
      productCode,
      provider: 'google_play',
      providerEnvironment: snapshot.providerEnvironment,
      providerProductId: snapshot.productId,
      purchaseKind: snapshot.productType === 'subscription' ? 'subscription' : 'consumable',
      providerTransactionKey
    });
  }

  private async mappingForSnapshot(
    productCode: string | null,
    snapshot: GooglePlayPurchaseSnapshot
  ): Promise<ProviderPriceMappingDto> {
    const product =
      productCode ??
      (
        await this.mappings.findActiveByProviderPrice(
          'google_play',
          syntheticPriceId(snapshot.productId, snapshot.productType, snapshot.basePlanId)
        )
      )?.productCode;
    if (!product) notFound('No active Google Play mapping exists for this purchase.', 'google_play_mapping_missing');
    const candidates = await this.mappings.listActiveByProduct(product);
    const mapping = candidates.find((candidate) => mappingMatches(candidate, snapshot, this.options.packageName));
    if (!mapping)
      notFound('No active Google Play mapping exists for this product and base plan.', 'google_play_mapping_missing');
    if (productCode && mapping.productCode !== productCode) {
      badRequest(
        'Google Play purchase does not belong to the authenticated service identity.',
        'google_play_product_mismatch'
      );
    }
    const metadata = playMetadata(mapping);
    if (
      snapshot.productType === 'one_time' &&
      (metadata.creditAmount === null || !Number.isInteger(metadata.creditAmount) || metadata.creditAmount <= 0)
    ) {
      notFound('Google Play credit-pack mapping is missing a valid credit amount.', 'google_play_mapping_invalid');
    }
    return mapping;
  }

  private async assertAccountBinding(
    billingAccountId: number,
    productCode: string,
    snapshot: GooglePlayPurchaseSnapshot
  ): Promise<void> {
    if (!snapshot.obfuscatedAccountId) {
      badRequest(
        'Google Play purchase is missing the required obfuscated account identifier.',
        'google_play_account_binding_missing'
      );
    }
    const link = await this.tokens.getOrCreateAccountLink({
      billingAccountId,
      productCode,
      packageName: this.options.packageName
    });
    if (link.obfuscatedAccountId !== snapshot.obfuscatedAccountId) {
      conflict(
        'Google Play purchase account binding does not match the authenticated Billing account.',
        'google_play_account_mismatch'
      );
    }
  }

  private async resolveAccount(
    record: GooglePlayPurchaseTokenRecord,
    snapshot: GooglePlayPurchaseSnapshot
  ): Promise<{ billingAccountId: number; productCode: string } | null> {
    if (record.billingAccountId !== null && record.productCode) {
      return { billingAccountId: record.billingAccountId, productCode: record.productCode };
    }
    if (!snapshot.obfuscatedAccountId) return null;
    const link = await this.tokens.findAccountLink(record.packageName, snapshot.obfuscatedAccountId);
    return link ? { billingAccountId: link.billingAccountId, productCode: link.productCode } : null;
  }

  private async verificationHashes(
    record: GooglePlayPurchaseTokenRecord,
    snapshot: GooglePlayPurchaseSnapshot
  ) {
    return {
      linkedPurchaseTokenHash: snapshot.linkedPurchaseToken ? this.hasher.hash(snapshot.linkedPurchaseToken) : null,
      latestOrderIdHash: await verifiedOrderHash(record, snapshot, this.hasher, this.subscriptions)
    };
  }

  private async validateLinkedPurchase(
    currentTokenHash: string,
    billingAccountId: number,
    linkedPurchaseTokenHash: string | null
  ): Promise<void> {
    if (linkedPurchaseTokenHash && linkedPurchaseTokenHash !== currentTokenHash) {
      const linked = await this.tokens.findByHash(linkedPurchaseTokenHash);
      if (
        linked?.billingAccountId !== null &&
        linked?.billingAccountId !== undefined &&
        linked.billingAccountId !== billingAccountId
      ) {
        conflict('Linked Google Play purchases cannot cross Billing accounts.', 'google_play_linked_account_mismatch');
      }
    }
  }

  private async assertSubscriptionAvailable(
    record: GooglePlayPurchaseTokenRecord,
    snapshot: GooglePlayPurchaseSnapshot
  ): Promise<void> {
    if (!isEntitledSnapshot(snapshot) || record.billingAccountId === null) return;
    const subscriptions = await this.subscriptions.listRecent({ billingAccountId: record.billingAccountId });
    const conflictRow = subscriptions.find((value) => {
      const subscription = value as Record<string, unknown>;
      if (subscription.status !== 'active' && subscription.status !== 'trialing') return false;
      if (isExpiredSubscription(subscription.currentPeriodEnd)) return false;
      if (subscription.provider === 'google_play' && subscription.providerSubscriptionId === record.purchaseTokenHash)
        return false;
      return (
        subscription.provider !== 'google_play' ||
        subscription.providerSubscriptionId !== record.linkedPurchaseTokenHash
      );
    });
    if (conflictRow) {
      conflict(
        'An active web, App Store, or unrelated Google Play subscription already exists for this account.',
        'google_play_subscription_conflict'
      );
    }
  }

  private async queueFinalization(purchaseTokenHash: string, status: GooglePlayFinalizationStatus): Promise<void> {
    if (status !== 'pending') return;
    await this.jobs.enqueue({
      jobType: 'google-play.finalize',
      jobId: `google-play:finalize:${purchaseTokenHash}`,
      payload: { purchaseTokenHash },
      maxAttempts: 12
    });
  }

  private async findOrCreateActiveAccount(input: {
    productCode: string;
    accountId: string;
    accountType: GooglePlayPurchaseContextRequest['accountType'];
    email?: string | undefined;
    displayName?: string | undefined;
  }): Promise<Record<string, unknown>> {
    const existing = await this.accounts.findRow(input.productCode, input.accountId);
    if (existing) {
      if (existing.deleted_at)
        conflict('Deleted Billing accounts cannot receive Google Play purchases.', 'google_play_account_deleted');
      return existing;
    }
    return this.accounts.upsert(input);
  }

  private async assertExternalAccountActive(productCode: string, accountId: string): Promise<void> {
    const existing = await this.accounts.findRow(productCode, accountId);
    if (existing?.deleted_at) {
      conflict('Deleted Billing accounts cannot receive Google Play purchases.', 'google_play_account_deleted');
    }
  }

  private async isDeletedAccount(billingAccountId: number): Promise<boolean> {
    const account = await this.accounts.findById(billingAccountId);
    return !account || Boolean(account.deleted_at);
  }

  private applyVoidedInvariant(
    record: GooglePlayPurchaseTokenRecord | null,
    snapshot: GooglePlayPurchaseSnapshot
  ): GooglePlayPurchaseSnapshot {
    if (!record?.voidedAt) return snapshot;
    if (record.productType === 'one_time' || snapshot.productType === 'one_time') {
      conflict('This Google Play purchase was voided and cannot be fulfilled.', 'google_play_purchase_voided');
    }
    const latestOrderIdHash = snapshot.latestOrderId ? this.hasher.hash(snapshot.latestOrderId) : null;
    if (!latestOrderIdHash && isEntitledSnapshot(snapshot)) requireSubscriptionOrder(snapshot.latestOrderId);
    if (latestOrderIdHash && record.latestOrderIdHash && record.latestOrderIdHash !== latestOrderIdHash) return snapshot;
    return {
      ...snapshot,
      purchaseState: 'revoked',
      rawProviderStatus: `${snapshot.rawProviderStatus}:VOIDED_ORDER`
    };
  }

  private requireEnabled(): void {
    if (!this.options.enabled) {
      serviceUnavailable('Google Play Billing is not enabled.', 'google_play_disabled');
    }
  }

  private withTokenOperation<T>(purchaseTokenHash: string, operation: () => Promise<T>): Promise<T> {
    return this.tokens.runWithOperationLock(purchaseTokenHash, operation);
  }
}

export async function verifiedOrderHash(
  record: GooglePlayPurchaseTokenRecord,
  snapshot: GooglePlayPurchaseSnapshot,
  hasher: GooglePlayTokenHasher,
  subscriptions: SubscriptionRepository
): Promise<string | null> {
  if (snapshot.latestOrderId) return hasher.hash(snapshot.latestOrderId);
  if (snapshot.productType !== 'subscription') return null;
  // Expiry can omit the order. Keep the last paid identity so a later refund survives replay.
  if (record.latestOrderIdHash) return record.latestOrderIdHash;
  if (record.billingAccountId === null || !record.productCode) return null;
  const subscription = await subscriptions.findByProvider('google_play', record.purchaseTokenHash, snapshot.providerEnvironment);
  if (!subscription || subscription.billingAccountId !== record.billingAccountId || subscription.productCode !== record.productCode) return null;
  const key = (subscription.metadata as Record<string, unknown> | null)?.currentPeriodKey;
  // Legacy period keys can also be expiry timestamps or the token hash itself.
  return typeof key === 'string' && /^[a-f0-9]{64}$/.test(key) && key !== record.purchaseTokenHash ? key : null;
}

function isExpiredSubscription(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  const date = value instanceof Date ? value : new Date(String(value));
  return !Number.isNaN(date.getTime()) && date.getTime() <= Date.now();
}

function deletedAccountFinalization(
  record: GooglePlayPurchaseTokenRecord,
  snapshot: GooglePlayPurchaseSnapshot
): GooglePlayFinalizationStatus {
  if (record.finalizationStatus === 'completed') return 'completed';
  if (record.finalizationStatus !== 'pending' && record.finalizationStatus !== 'failed') return 'not_required';
  return finalizationFor(snapshot) === 'completed' ? 'completed' : 'pending';
}

function mappingMatches(
  mapping: ProviderPriceMappingDto,
  snapshot: GooglePlayPurchaseSnapshot,
  packageName: string
): boolean {
  if (mapping.provider !== 'google_play' || mapping.providerProductId !== snapshot.productId) return false;
  const metadata = playMetadata(mapping);
  if (metadata.packageName !== packageName) return false;
  if (metadata.productType !== snapshot.productType) return false;
  return snapshot.productType !== 'subscription' || metadata.basePlanId === snapshot.basePlanId;
}

function playMetadata(mapping: ProviderPriceMappingDto): {
  packageName: string | null;
  productType: GooglePlayProductType | null;
  basePlanId: string | null;
  creditAmount: number | null;
} {
  const metadata =
    mapping.metadata && typeof mapping.metadata === 'object' && !Array.isArray(mapping.metadata)
      ? (mapping.metadata as Record<string, unknown>)
      : {};
  const productType =
    metadata.productType === 'subscription' || metadata.productType === 'one_time' ? metadata.productType : null;
  return {
    packageName: typeof metadata.packageName === 'string' ? metadata.packageName : null,
    productType,
    basePlanId: typeof metadata.basePlanId === 'string' ? metadata.basePlanId : null,
    creditAmount: typeof metadata.creditAmount === 'number' ? metadata.creditAmount : null
  };
}

function syntheticPriceId(productId: string, productType: GooglePlayProductType, basePlanId: string | null): string {
  return productType === 'subscription' ? `subscription:${productId}:${basePlanId ?? ''}` : `one_time:${productId}`;
}

function productIdFromSyntheticPrice(value: string): string {
  const parts = value.split(':');
  return parts.length >= 2 ? parts[1]! : value;
}

function nextSubscriptionCheck(snapshot: GooglePlayPurchaseSnapshot): Date | null {
  if (snapshot.productType !== 'subscription' || snapshot.providerEnvironment !== 'production' ||
      snapshot.purchaseState !== 'active' || snapshot.cancelAtPeriodEnd ||
      snapshot.acknowledgementState !== 'completed' || !snapshot.expiryTime) return null;

  // Healthy paid periods get a daily safety check. Within a day of renewal use the ordinary hourly pass.
  const day = 24 * 60 * 60_000;
  const now = Date.now();
  const next = Math.min(now + day, snapshot.expiryTime.getTime() - day);
  return next > now ? new Date(next) : null;
}

function finalizationFor(snapshot: GooglePlayPurchaseSnapshot): GooglePlayFinalizationStatus {
  if (!isEntitledSnapshot(snapshot)) return 'not_required';
  if (snapshot.productType === 'subscription') {
    return snapshot.acknowledgementState === 'completed' ? 'completed' : 'pending';
  }
  return snapshot.consumptionState === 'completed' ? 'completed' : 'pending';
}

export function googlePlaySubscriptionStatus(snapshot: GooglePlayPurchaseSnapshot): SubscriptionStatus {
  if (snapshot.purchaseState === 'active' || snapshot.purchaseState === 'grace_period') return 'active';
  if (isFutureCanceled(snapshot)) return 'active';
  if (snapshot.purchaseState === 'pending') return 'incomplete';
  if (snapshot.purchaseState === 'on_hold') return 'past_due';
  if (snapshot.purchaseState === 'paused') return 'paused';
  return 'canceled';
}

function purchaseStatus(snapshot: GooglePlayPurchaseSnapshot): PurchaseStatus {
  if (snapshot.purchaseState === 'active') return 'completed';
  if (snapshot.purchaseState === 'pending') return 'pending';
  return 'canceled';
}

function isFutureCanceled(snapshot: GooglePlayPurchaseSnapshot): boolean {
  return (
    snapshot.purchaseState === 'canceled' && Boolean(snapshot.expiryTime && snapshot.expiryTime.getTime() > Date.now())
  );
}

function isEntitledSnapshot(snapshot: GooglePlayPurchaseSnapshot): boolean {
  if (snapshot.productType === 'one_time') return snapshot.purchaseState === 'active';
  return googlePlaySubscriptionStatus(snapshot) === 'active';
}

function validateFulfillmentSnapshot(snapshot: GooglePlayPurchaseSnapshot): void {
  if (snapshot.productType === 'subscription' && isEntitledSnapshot(snapshot)) {
    requireSubscriptionOrder(snapshot.latestOrderId);
  }
  if (!Number.isInteger(snapshot.quantity) || snapshot.quantity !== 1) {
    conflict(
      'Google Play purchases containing multiple quantities or bundled line items require operator review.',
      'google_play_unsupported_quantity'
    );
  }
}

function sanitizedMetadata(snapshot: GooglePlayPurchaseSnapshot): Record<string, unknown> {
  return {
    providerEnvironment: snapshot.providerEnvironment,
    productId: snapshot.productId,
    productType: snapshot.productType,
    basePlanId: snapshot.basePlanId,
    purchaseState: snapshot.purchaseState,
    rawProviderStatus: snapshot.rawProviderStatus,
    acknowledgementState: snapshot.acknowledgementState,
    consumptionState: snapshot.consumptionState,
    purchaseTime: snapshot.purchaseTime?.toISOString() ?? null,
    expiryTime: snapshot.expiryTime?.toISOString() ?? null,
    cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd,
    quantity: snapshot.quantity
  };
}

function clampToAuthorizationExpiry(value: Date | null, authorizationExpiry: Date | null): Date | null {
  if (!authorizationExpiry) return value;
  if (!value || value.getTime() > authorizationExpiry.getTime()) return authorizationExpiry;
  return value;
}

function response(
  record: GooglePlayPurchaseTokenRecord,
  mapping: ProviderPriceMappingDto,
  snapshot: GooglePlayPurchaseSnapshot,
  status: string,
  subscriptionEntitled: boolean,
  extra: { subscriptionId?: string; purchaseId?: number; creditGrant?: CheckoutCreditGrantSummary } = {}
): GooglePlayPurchaseVerifyResponse {
  return {
    provider: 'google_play',
    productCode: record.productCode!,
    planCode: mapping.planCode,
    productId: snapshot.productId,
    basePlanId: snapshot.basePlanId,
    status,
    fulfilled: snapshot.productType === 'subscription' ? subscriptionEntitled : status === 'completed',
    subscriptionEntitled: snapshot.productType === 'subscription' ? subscriptionEntitled : false,
    ...extra,
    finalizationStatus: record.finalizationStatus
  };
}

function toCreditGrantSummary(grant: UsageCreditGrantDto, planCode: string): CheckoutCreditGrantSummary {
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

function safePublisherCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'publisher_request_failed';
  return code.slice(0, 120);
}
