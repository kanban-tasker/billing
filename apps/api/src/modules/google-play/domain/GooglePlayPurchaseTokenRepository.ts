import type { GooglePlayProductType, GooglePlayPurchaseSnapshot } from './GooglePlayPublisher.js';

export type GooglePlayFinalizationStatus = 'not_required' | 'pending' | 'completed' | 'failed';
export type GooglePlayReconciliationStatus = 'eligible' | 'retry_wait' | 'quarantined';

export interface GooglePlayAccountLink {
  billingAccountId: number;
  productCode: string;
  packageName: string;
  obfuscatedAccountId: string;
}

export interface GooglePlayPurchaseTokenRecord {
  id: number;
  purchaseTokenHash: string;
  billingAccountId: number | null;
  productCode: string | null;
  packageName: string;
  productId: string | null;
  productType: GooglePlayProductType | null;
  providerEnvironment: 'production' | 'test' | null;
  basePlanId: string | null;
  linkedPurchaseTokenHash: string | null;
  latestOrderIdHash: string | null;
  purchaseState: string;
  rawProviderStatus: string | null;
  fulfillmentStatus: string;
  fulfillmentErrorCode: string | null;
  acknowledgementState: string;
  consumptionState: string;
  finalizationStatus: GooglePlayFinalizationStatus;
  finalizationAttempts: number;
  finalizationErrorCode: string | null;
  reconciliationStatus: GooglePlayReconciliationStatus;
  reconciliationAttempts: number;
  nextReconciliationAt: Date | null;
  reconciliationErrorCode: string | null;
  quarantinedAt: Date | null;
  purchaseTime: Date | null;
  expiryTime: Date | null;
  cancelAtPeriodEnd: boolean;
  lastVerifiedAt: Date | null;
  voidedAt: Date | null;
  reportedState: string | null;
  reportedRevision: number;
}

export interface GooglePlayTokenClaim {
  purchaseTokenHash: string;
  token: string;
  expiresAt: Date;
}

export interface GooglePlayPurchaseTokenRepository {
  runWithOperationLock<T>(
    purchaseTokenHash: string,
    operation: () => Promise<T>,
    mode?: 'verification' | 'background'
  ): Promise<T>;
  getOrCreateAccountLink(input: {
    billingAccountId: number;
    productCode: string;
    packageName: string;
  }): Promise<GooglePlayAccountLink>;
  findAccountLink(packageName: string, obfuscatedAccountId: string): Promise<GooglePlayAccountLink | null>;
  storeToken(input: {
    purchaseToken: string;
    packageName: string;
    productId: string | null;
    productType: GooglePlayProductType | null;
  }): Promise<GooglePlayPurchaseTokenRecord>;
  findByHash(purchaseTokenHash: string): Promise<GooglePlayPurchaseTokenRecord | null>;
  readPurchaseToken(purchaseTokenHash: string): Promise<string>;
  bindVerified(input: {
    purchaseTokenHash: string;
    billingAccountId: number;
    productCode: string;
    snapshot: GooglePlayPurchaseSnapshot;
    linkedPurchaseTokenHash: string | null;
    latestOrderIdHash: string | null;
    finalizationStatus: GooglePlayFinalizationStatus;
  }): Promise<GooglePlayPurchaseTokenRecord>;
  updateVerification(input: {
    purchaseTokenHash: string;
    snapshot: GooglePlayPurchaseSnapshot;
    linkedPurchaseTokenHash: string | null;
    latestOrderIdHash: string | null;
    finalizationStatus: GooglePlayFinalizationStatus;
  }): Promise<GooglePlayPurchaseTokenRecord>;
  updateFinalization(input: {
    purchaseTokenHash: string;
    status: GooglePlayFinalizationStatus;
    acknowledgementState?: string | undefined;
    consumptionState?: string | undefined;
    errorCode?: string | null | undefined;
  }): Promise<void>;
  markFulfilled(purchaseTokenHash: string, finalizationStatus: GooglePlayFinalizationStatus): Promise<boolean>;
  markFulfillmentFailed(purchaseTokenHash: string, errorCode: string): Promise<void>;
  clearReconciliationFailure(purchaseTokenHash: string, nextCheck?: Date | null): Promise<void>;
  scheduleReconciliationRetry(purchaseTokenHash: string, nextAttemptAt: Date, errorCode: string): Promise<void>;
  quarantine(purchaseTokenHash: string, errorCode: string): Promise<void>;
  markVoided(purchaseTokenHash: string, orderIdHash: string, voidedAt: Date, reason: string): Promise<void>;
  tryAcquireOperationLock(purchaseTokenHash: string, lockId: string, lockedUntil: Date): Promise<boolean>;
  releaseOperationLock(purchaseTokenHash: string, lockId: string): Promise<void>;
  markActivityReported(hash: string, state: string, revision: number): Promise<void>;
  lastVoidSweep(packageName: string): Promise<number | null>;
  advanceVoidSweep(packageName: string, throughMs: number): Promise<void>;
  listPendingFinalization(limit: number): Promise<GooglePlayPurchaseTokenRecord[]>;
  // Exclude completed, verified-expired subscriptions older than this provider query cutoff.
  listForReconciliation(limit: number, expiredSubscriptionCutoff: Date): Promise<GooglePlayPurchaseTokenRecord[]>;
}
