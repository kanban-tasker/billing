import type { JWSRenewalInfoDecodedPayload, JWSTransactionDecodedPayload } from '@apple/app-store-server-library';
import type { UsageGrantInput } from '../../usage/application/UsageDtos.js';
import type { AppleStatusTarget } from './AppleStatusQueue.js';

// A well-scoped response with no matching test chain conveys no entitlement.
export class MissingSandboxChain extends Error {}
export const SANDBOX_RECHECK_WINDOW_MS = 60 * 60_000;

export type AppleReconciliationResult = {
  outcome: 'active' | 'canceled' | 'expired' | 'revoked' | 'retry' | 'grace' | 'stale' | 'review';
};

export interface AppleSubscriptionSnapshot {
  status: number;
  verified: {
    transaction: JWSTransactionDecodedPayload;
    signedTransactionInfo: string;
    providerEnvironment: AppleStatusTarget['environment'];
  };
  renewalInfo: JWSRenewalInfoDecodedPayload;
}

export interface AppleSubscriptionObservation extends AppleStatusTarget {
  planCode: string;
  snapshot: AppleSubscriptionSnapshot;
  priorTransaction: string;
  allowReplacementClaim: boolean;
  renewal: {
    cancelAtPeriodEnd: boolean;
    pendingPlanCode: string | null;
    pendingProductId: string | null;
    pendingEffectiveDate: string | null;
  };
  currentGrant: UsageGrantInput | null;
}

// A status response has two independently signed documents. Never infer a
// renewal, cancellation or entitlement from just one of them.
export function boundSnapshot(target: AppleStatusTarget, bundle: string, snapshot: AppleSubscriptionSnapshot) {
  const { verified, renewalInfo: renewal } = snapshot;
  const tx = verified.transaction;
  return Boolean(bundle && verified.signedTransactionInfo && verified.providerEnvironment === target.environment &&
    tx.environment?.toLowerCase() === target.environment && renewal.environment?.toLowerCase() === target.environment &&
    tx.bundleId === bundle && tx.transactionId && tx.originalTransactionId === target.chainId &&
    tx.originalTransactionId === renewal.originalTransactionId && tx.productId && tx.productId === renewal.productId &&
    tx.subscriptionGroupIdentifier && tx.type === 'Auto-Renewable Subscription' && !tx.isUpgraded &&
    tx.inAppOwnershipType === 'PURCHASED' && tx.appAccountToken &&
    (!renewal.appAccountToken || tx.appAccountToken.toLowerCase() === renewal.appAccountToken.toLowerCase()) &&
    (tx.transactionReason === 'RENEWAL' || tx.transactionReason === 'PURCHASE') &&
    (renewal.autoRenewStatus === 0 || renewal.autoRenewStatus === 1) &&
    [tx.purchaseDate, tx.expiresDate, tx.signedDate, renewal.signedDate].every(value =>
      typeof value === 'number' && Number.isSafeInteger(value) && value > 0) && tx.expiresDate! > tx.purchaseDate!);
}
