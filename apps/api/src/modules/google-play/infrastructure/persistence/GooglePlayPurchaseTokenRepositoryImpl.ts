import { randomBytes } from 'node:crypto';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { conflict, notFound, serviceUnavailable } from '../../../../http/errors.js';
import { GooglePlayVerificationUnclaimedError } from '../../application/GooglePlayVerificationUnclaimedError.js';
import type {
  GooglePlayAccountLink,
  GooglePlayFinalizationStatus,
  GooglePlayPurchaseTokenRecord,
  GooglePlayPurchaseTokenRepository
} from '../../domain/GooglePlayPurchaseTokenRepository.js';
import type { GooglePlayProductType, GooglePlayPurchaseSnapshot } from '../../domain/GooglePlayPublisher.js';
import type { GooglePlayTokenVault } from '../../domain/GooglePlayTokenVault.js';
import type { GooglePlayTokenHasher } from '../../domain/GooglePlayTokenHasher.js';
import { RenewableWork } from '../../../jobs/application/RenewableWork.js';
import type { LeaseOptions } from '../../../jobs/domain/WorkLease.js';
import { GooglePlayTokenExecutionContext } from '../GooglePlayTokenExecutionContext.js';
import { GooglePlayPurchaseTokenDao } from './GooglePlayPurchaseTokenDao.js';

const VERIFICATION_CLAIM_BUDGET_MS = 1_500;
const VERIFICATION_CLAIM_DELAYS_MS = [100, 200, 300, 350, 400] as const;

@injectable()
export class GooglePlayPurchaseTokenRepositoryImpl implements GooglePlayPurchaseTokenRepository {
  constructor(
    @inject(TYPES.GooglePlayPurchaseTokenDao) private readonly dao: GooglePlayPurchaseTokenDao,
    @inject(TYPES.GooglePlayTokenVault) private readonly vault: GooglePlayTokenVault,
    @inject(TYPES.GooglePlayTokenHasher) private readonly hasher: GooglePlayTokenHasher,
    @inject(TYPES.WorkLeaseOptions) private readonly leases: LeaseOptions
  ) {}

  async runWithOperationLock<T>(
    purchaseTokenHash: string,
    operation: () => Promise<T>,
    mode: 'verification' | 'background' = 'background'
  ): Promise<T> {
    const deadline = performance.now() + VERIFICATION_CLAIM_BUDGET_MS;
    let claim = await this.dao.claimOperation(purchaseTokenHash, this.leases.durationMs);
    // A renewal can briefly own the token. Only retry an unclaimed lease, never the operation.
    if (claim === null && mode === 'verification') {
      for (const delayMs of VERIFICATION_CLAIM_DELAYS_MS) {
        if (performance.now() + delayMs >= deadline) break;
        await new Promise<void>(resolve => setTimeout(resolve, delayMs));
        if (performance.now() >= deadline) break;
        claim = await this.dao.claimOperation(purchaseTokenHash, this.leases.durationMs);
        if (claim) break;
      }
      if (claim === null) throw new GooglePlayVerificationUnclaimedError();
    }
    if (!claim) {
      serviceUnavailable('This Google Play purchase is already being processed.', 'google_play_operation_busy');
    }
    const work = new RenewableWork(this.leases.renewalMs);
    try {
      return await work.run(
        () => this.dao.renewOperation(claim, this.leases.durationMs),
        (signal) => GooglePlayTokenExecutionContext.run(claim, signal, operation)
      );
    } finally {
      await this.dao.releaseOperationLock(purchaseTokenHash, claim.token);
    }
  }

  async getOrCreateAccountLink(input: {
    billingAccountId: number;
    productCode: string;
    packageName: string;
  }): Promise<GooglePlayAccountLink> {
    const existing = await this.dao.findAccountLink(input.billingAccountId, input.packageName);
    if (existing) return toAccountLink(existing);
    return toAccountLink(
      await this.dao.createAccountLink({
        ...input,
        obfuscatedAccountId: randomBytes(32).toString('base64url')
      })
    );
  }

  async findAccountLink(packageName: string, obfuscatedAccountId: string): Promise<GooglePlayAccountLink | null> {
    const row = await this.dao.findAccountLinkByObfuscated(packageName, obfuscatedAccountId);
    return row ? toAccountLink(row) : null;
  }

  async storeToken(input: {
    purchaseToken: string;
    packageName: string;
    productId: string | null;
    productType: GooglePlayProductType | null;
  }): Promise<GooglePlayPurchaseTokenRecord> {
    const purchaseTokenHash = this.hasher.hash(input.purchaseToken);
    const existing = await this.dao.findToken(purchaseTokenHash);
    if (existing) {
      const provisional =
        (existing.billing_account_id === null || existing.billing_account_id === undefined) &&
        (existing.last_verified_at === null || existing.last_verified_at === undefined);
      if (!provisional) assertTokenIdentity(existing, input);
      return toTokenRecord(
        await this.dao.fillTokenIdentity({
          purchaseTokenHash,
          productId: input.productId,
          productType: input.productType,
          replace: provisional
        })
      );
    }
    const row = await this.dao.createToken({
      purchaseTokenHash,
      encrypted: this.vault.encrypt(input.purchaseToken),
      packageName: input.packageName,
      productId: input.productId,
      productType: input.productType
    });
    assertTokenIdentity(row, input);
    return toTokenRecord(row);
  }

  async findByHash(purchaseTokenHash: string): Promise<GooglePlayPurchaseTokenRecord | null> {
    const row = await this.dao.findToken(purchaseTokenHash);
    return row ? toTokenRecord(row) : null;
  }

  async readPurchaseToken(purchaseTokenHash: string): Promise<string> {
    const row = await this.dao.findToken(purchaseTokenHash);
    if (!row) notFound('Google Play purchase token record was not found.');
    return this.vault.decrypt({
      ciphertext: String(row.purchase_token_ciphertext),
      iv: String(row.purchase_token_iv),
      authTag: String(row.purchase_token_auth_tag),
      keyVersion: Number(row.encryption_key_version)
    });
  }

  async bindVerified(input: {
    purchaseTokenHash: string;
    billingAccountId: number;
    productCode: string;
    snapshot: GooglePlayPurchaseSnapshot;
    linkedPurchaseTokenHash: string | null;
    latestOrderIdHash: string | null;
    finalizationStatus: GooglePlayFinalizationStatus;
  }): Promise<GooglePlayPurchaseTokenRecord> {
    const existing = await this.dao.findToken(input.purchaseTokenHash);
    if (!existing) notFound('Google Play purchase token record was not found.');
    if (existing.billing_account_id !== null && Number(existing.billing_account_id) !== input.billingAccountId) {
      conflict('This Google Play purchase belongs to a different Billing account.', 'google_play_account_mismatch');
    }
    if (existing.product_code !== null && String(existing.product_code) !== input.productCode) {
      conflict('This Google Play purchase belongs to a different Billing product.', 'google_play_product_mismatch');
    }
    const updated = await this.dao.updateVerification(input);
    if (Number(updated.billing_account_id) !== input.billingAccountId) {
      conflict('This Google Play purchase belongs to a different Billing account.', 'google_play_account_mismatch');
    }
    if (String(updated.product_code) !== input.productCode) {
      conflict('This Google Play purchase belongs to a different Billing product.', 'google_play_product_mismatch');
    }
    return toTokenRecord(updated);
  }

  async updateVerification(input: {
    purchaseTokenHash: string;
    snapshot: GooglePlayPurchaseSnapshot;
    linkedPurchaseTokenHash: string | null;
    latestOrderIdHash: string | null;
    finalizationStatus: GooglePlayFinalizationStatus;
  }): Promise<GooglePlayPurchaseTokenRecord> {
    return toTokenRecord(await this.dao.updateVerification(input));
  }

  async updateFinalization(input: {
    purchaseTokenHash: string;
    status: GooglePlayFinalizationStatus;
    acknowledgementState?: string | undefined;
    consumptionState?: string | undefined;
    errorCode?: string | null | undefined;
  }): Promise<void> {
    await this.dao.updateFinalization(input);
  }

  async markFulfilled(purchaseTokenHash: string, finalizationStatus: GooglePlayFinalizationStatus): Promise<boolean> {
    return (await this.dao.markFulfilled(purchaseTokenHash, finalizationStatus)) === 1;
  }

  async markFulfillmentFailed(purchaseTokenHash: string, errorCode: string): Promise<void> {
    await this.dao.markFulfillmentFailed(purchaseTokenHash, errorCode);
  }

  async clearReconciliationFailure(purchaseTokenHash: string, nextCheck?: Date | null): Promise<void> {
    await this.dao.clearReconciliationFailure(purchaseTokenHash, nextCheck);
  }

  async scheduleReconciliationRetry(purchaseTokenHash: string, nextAttemptAt: Date, errorCode: string): Promise<void> {
    await this.dao.scheduleReconciliationRetry(purchaseTokenHash, nextAttemptAt, errorCode);
  }

  async quarantine(purchaseTokenHash: string, errorCode: string): Promise<void> {
    await this.dao.quarantine(purchaseTokenHash, errorCode);
  }

  async markVoided(purchaseTokenHash: string, orderIdHash: string, voidedAt: Date, reason: string): Promise<void> {
    await this.dao.markVoided(purchaseTokenHash, orderIdHash, voidedAt, reason);
  }

  async tryAcquireOperationLock(purchaseTokenHash: string, lockId: string, lockedUntil: Date): Promise<boolean> {
    return (await this.dao.tryAcquireOperationLock(purchaseTokenHash, lockId, lockedUntil)) === 1;
  }

  async releaseOperationLock(purchaseTokenHash: string, lockId: string): Promise<void> {
    await this.dao.releaseOperationLock(purchaseTokenHash, lockId);
  }

  markActivityReported(hash: string, state: string, revision: number): Promise<void> {
    return this.dao.markActivityReported(hash, state, revision);
  }

  lastVoidSweep(packageName: string): Promise<number | null> {
    return this.dao.lastVoidSweep(packageName);
  }

  advanceVoidSweep(packageName: string, throughMs: number): Promise<void> {
    return this.dao.advanceVoidSweep(packageName, throughMs);
  }

  async listPendingFinalization(limit: number): Promise<GooglePlayPurchaseTokenRecord[]> {
    return (await this.dao.listPendingFinalization(limit)).map(toTokenRecord);
  }

  async listForReconciliation(limit: number, expiredSubscriptionCutoff: Date): Promise<GooglePlayPurchaseTokenRecord[]> {
    return (await this.dao.listForReconciliation(limit, expiredSubscriptionCutoff)).map(toTokenRecord);
  }
}

function assertTokenIdentity(
  row: Record<string, unknown>,
  input: { packageName: string; productId: string | null; productType: GooglePlayProductType | null }
): void {
  const productIdMismatch =
    row.product_id !== null &&
    row.product_id !== undefined &&
    input.productId !== null &&
    String(row.product_id) !== input.productId;
  const productTypeMismatch =
    row.product_type !== null &&
    row.product_type !== undefined &&
    input.productType !== null &&
    String(row.product_type) !== input.productType;
  if (String(row.package_name) !== input.packageName || productIdMismatch || productTypeMismatch) {
    conflict(
      'The Google Play purchase token was already observed with different product details.',
      'google_play_token_identity_mismatch'
    );
  }
}

function toAccountLink(row: Record<string, unknown>): GooglePlayAccountLink {
  return {
    billingAccountId: Number(row.billing_account_id),
    productCode: String(row.product_code),
    packageName: String(row.package_name),
    obfuscatedAccountId: String(row.obfuscated_account_id)
  };
}

function toTokenRecord(row: Record<string, unknown>): GooglePlayPurchaseTokenRecord {
  return {
    id: Number(row.id),
    purchaseTokenHash: String(row.purchase_token_hash),
    billingAccountId: nullableNumber(row.billing_account_id),
    productCode: nullableString(row.product_code),
    packageName: String(row.package_name),
    productId: nullableString(row.product_id),
    productType: nullableString(row.product_type) as GooglePlayProductType | null,
    providerEnvironment: nullableString(row.provider_environment) as 'production' | 'test' | null,
    basePlanId: nullableString(row.base_plan_id),
    linkedPurchaseTokenHash: nullableString(row.linked_purchase_token_hash),
    latestOrderIdHash: nullableString(row.latest_order_id_hash),
    purchaseState: String(row.purchase_state),
    rawProviderStatus: nullableString(row.raw_provider_status),
    fulfillmentStatus: String(row.fulfillment_status ?? 'pending'),
    fulfillmentErrorCode: nullableString(row.fulfillment_error_code),
    acknowledgementState: String(row.acknowledgement_state),
    consumptionState: String(row.consumption_state),
    finalizationStatus: String(row.finalization_status) as GooglePlayFinalizationStatus,
    finalizationAttempts: Number(row.finalization_attempts ?? 0),
    finalizationErrorCode: nullableString(row.finalization_error_code),
    reconciliationStatus: String(
      row.reconciliation_status ?? 'eligible'
    ) as GooglePlayPurchaseTokenRecord['reconciliationStatus'],
    reconciliationAttempts: Number(row.reconciliation_attempts ?? 0),
    nextReconciliationAt: nullableDate(row.next_reconciliation_at),
    reconciliationErrorCode: nullableString(row.reconciliation_error_code),
    quarantinedAt: nullableDate(row.quarantined_at),
    purchaseTime: nullableDate(row.purchase_time),
    expiryTime: nullableDate(row.expiry_time),
    cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
    lastVerifiedAt: nullableDate(row.last_verified_at),
    reportedState: nullableString(row.reported_state),
    reportedRevision: Number(row.reported_revision ?? 0),
    voidedAt: nullableDate(row.voided_at)
  };
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function nullableDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(typeof value === 'number' ? value : String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}
