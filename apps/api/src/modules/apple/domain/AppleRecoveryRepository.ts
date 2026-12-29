import type { ProviderSubscriptionLifecycleInput, ProviderSubscriptionLifecycleResult } from '../../subscriptions/domain/SubscriptionRepository.js';
import type { FinalizeTestPurchaseConsumptionInput } from '../../review-access/application/ReviewAccessDtos.js';
import type { UsageGrantInput } from '../../usage/application/UsageDtos.js';
import type { RecoveryPeriod } from './AppleRecoveryHistory.js';
import type { AppleReconciliationResult, AppleSubscriptionObservation } from './AppleSubscriptionObservation.js';

export interface RenewalGap {
  history: RecoveryPeriod[];
  target: RecoveryPeriod;
}

export interface RecoveryAllowance extends RecoveryPeriod {
  grant: UsageGrantInput | null;
}

export interface ApplePeriodFinancialEvent {
  state: 'revoked' | 'reversed';
  signedAt: number | null;
  eventId: string | null;
}

export interface RecoveryActivation {
  signedAt?: number;

  revoked?: boolean;
  currentGrant?: UsageGrantInput | null;
  suppressCurrentAllowance?: boolean;
  lifecycle: ProviderSubscriptionLifecycleInput;
  transaction: string;
  product: string;
  authorization: Omit<FinalizeTestPurchaseConsumptionInput, 'fulfillment'> | null;
}

export interface Chain {
  productCode: string;
  environment: 'sandbox' | 'production';
  chainId: string;
}
export interface Claim extends Chain {
  source: number;
  destination: number;
}
export interface AppleRecoveryRepository {
  reconcileSubscription(input: AppleSubscriptionObservation): Promise<AppleReconciliationResult>;
  applyFinancialEvent(chain: Chain, transaction: string, start: number, event: ApplePeriodFinancialEvent): Promise<void>;
  fulfillSubscription(chain: Chain, account: number, input: RecoveryActivation): Promise<ProviderSubscriptionLifecycleResult>;
  delivered(chain: Chain, account: number, transactionId: string, productId: string): Promise<boolean>;
  historicallyDelivered(chain: Chain, account: number, tx: string, periodStart: number, plan: string): Promise<boolean>;
  deletedOwnerDelivered(chain: Chain, destination: number, period: RecoveryPeriod, plan: string): Promise<boolean>;
  recordDelivery(chain: Chain, account: number, transactionId: string, productId: string): Promise<void>;
  cutover(chain: Chain, destination: number): Promise<{ time: number; suppressCredit: boolean; transaction: string } | undefined>;
  approve(claim: Claim, reviewer: string): Promise<void>;
  reserve(claim: Claim, boundNewPurchase: boolean, transaction: string, purchaseTime: number): Promise<void>;
  statusFor(chain: Chain, destination: number): Promise<'approved' | 'started_review' | 'started_purchase' | undefined>;
  beginTokenUpdate(claim: Claim): Promise<boolean>;
  trackOperation(operationId: string, externalAccount: string, chain: Chain, account: number, tx: string, product: string, settlement?: boolean): Promise<void>;
  eligibleDestination(claim: Claim, periods: RecoveryPeriod[]): Promise<boolean>;
  renewalGapAvailable(claim: Claim, gap: RenewalGap, plan: string): Promise<boolean>;
  sandboxTestDeclined(claim: Claim, periods: RecoveryPeriod[], plan: string, bundle: string, token: string): Promise<boolean>;
  missedPeriodsEligible(claim: Claim, periods: RecoveryPeriod[], plan: string): Promise<boolean>;
  settleMissedPeriods(claim: Claim, periods: RecoveryAllowance[], plan: string, token: string, authorizationEnd: Date | null, consumptionId: number | null, operationId?: string, gap?: RenewalGap): Promise<void>;
  missedPeriodRevoked(chain: Chain, transaction: string, periodStart?: number): Promise<boolean>;
  revokeMissedPeriod(chain: Chain, transaction: string, start: number, trackUnseen: boolean): Promise<void>;
  link(claim: Claim, periods?: RecoveryAllowance[], activation?: RecoveryActivation): Promise<void>;
}
