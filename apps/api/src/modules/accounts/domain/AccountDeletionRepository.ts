import type { WorkLease } from '../../jobs/domain/WorkLease.js';

export interface AccountDeletionIdentity {
  productCode: string;
  accountId: string;
  operationId: string;
}

export interface AccountDeletionAcceptance extends AccountDeletionIdentity {
  accountType: string;
  fingerprint: string;
}

export interface AccountDeletionClaim {
  operationId: string;
  productCode: string;
  billingAccountId: number;
  accountGeneration: number;
  stage: AccountDeletionStage;
  lease: WorkLease;
}

export type AccountDeletionStage =
  | 'snapshot_subscriptions'
  | 'snapshot_customers'
  | 'provider_cleanup'
  | 'local_cleanup'
  | 'product_confirmation'
  | 'completed';

export type AccountDeletionStatus =
  | 'pending'
  | 'processing'
  | 'attention'
  | 'ready_for_product_confirmation'
  | 'completed';

export interface AccountDeletionSnapshot {
  operationId: string;
  status: AccountDeletionStatus;
  stage: AccountDeletionStage;
  failureCode: string | null;
  result: AccountDeletionResult | null;
}

export interface AccountDeletionResult {
  canceledSubscriptionCount: number;
  contactAnonymized: boolean;
  warningCodes: readonly string[];
}

export interface AccountDeletionCanceledSubscription {
  provider: string;
  providerSubscriptionId: string;
  status: string;
}

export type AccountDeletionAcceptanceResult =
  | { status: 'accepted' | 'existing'; operation: AccountDeletionSnapshot }
  | { status: 'conflict' };

export interface AccountDeletionRepository {
  accept(input: AccountDeletionAcceptance): Promise<AccountDeletionAcceptanceResult>;
  find(identity: AccountDeletionIdentity): Promise<AccountDeletionSnapshot | null>;
  readCanceledSubscriptions(identity: AccountDeletionIdentity): Promise<readonly AccountDeletionCanceledSubscription[] | null>;
  claim(operationId: string, owner: string): Promise<AccountDeletionClaim | null>;
  renew(claim: AccountDeletionClaim): Promise<boolean>;
  defer(claim: AccountDeletionClaim, delayMs: number, failureCode: string | null): Promise<boolean>;
  confirmProductDeletion(identity: AccountDeletionIdentity): Promise<boolean>;
}
