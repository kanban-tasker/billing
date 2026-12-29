import type { WorkLease } from '../../jobs/domain/WorkLease.js';

export type ProviderOperationKind =
  | 'customer.create'
  | 'checkout.create'
  | 'subscription.cancel'
  | 'subscription.resume'
  | 'subscription.change'
  | 'account-delete.subscription.cancel'
  | 'account-delete.customer.anonymize'
  | 'purchase.refund';

export interface ProviderOperationInput {
  productCode: string;
  billingAccountId: number;
  accountGeneration: number;
  provider: string;
  environment: string;
  kind: ProviderOperationKind;
  scope: string;
  identity: string;
  fingerprint: string;
  request: unknown;
  replayWindowMs: number;
  providerKey?: string | undefined;
  deletionOperationId?: string | undefined;
  recoveryJobType?: 'refund.recover' | 'subscription-action.recover' | undefined;
}

export interface ProviderOperation {
  id: string;
  input: ProviderOperationInput;
  providerKey: string;
  result: unknown;
}

export interface ClaimedProviderOperation extends ProviderOperation {
  claim: WorkLease;
}

export type ProviderOperationAcquisition =
  | { status: 'claimed'; operation: ClaimedProviderOperation }
  | { status: 'succeeded'; operation: ProviderOperation }
  | { status: 'busy' }
  | { status: 'attention' }
  | { status: 'conflict' }
  | { status: 'unavailable' };

export interface ProviderOperationRepository {
  find(id: string): Promise<ProviderOperation | null>;
  acquire(input: ProviderOperationInput, owner: string): Promise<ProviderOperationAcquisition>;
  renew(operation: ClaimedProviderOperation): Promise<boolean>;
  succeed(operation: ClaimedProviderOperation, result: unknown): Promise<boolean>;
  uncertain(operation: ClaimedProviderOperation): Promise<boolean>;
}

export interface ProviderOperationExecutionContext {
  run<T>(operation: ClaimedProviderOperation, work: () => Promise<T>, signal: AbortSignal): Promise<T>;
}

export type ProviderOperationEnvironments = Readonly<Record<string, string>>;
