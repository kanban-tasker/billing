export type BillingMutationKind = 'Apple' | 'GooglePlay' | 'Checkout' | 'Contact' | 'Reserve' | 'Commit' | 'Release';
export type BillingMutationState = 'executing' | 'succeeded' | 'rejected' | 'uncertain' | 'not_admitted';
export interface BillingMutationIdentity {
  productCode: string;
  accountId: string;
  operationId: string;
  kind: BillingMutationKind;
}
export interface BillingMutationReceipt extends BillingMutationIdentity {
  state: BillingMutationState;
  fingerprint: string;
}
export interface BillingMutationRepository {
  admit(input: BillingMutationIdentity, fingerprint: string): Promise<boolean>;
  finish(input: BillingMutationIdentity, state: 'succeeded' | 'rejected' | 'uncertain', failureCode?: string): Promise<void>;
  reconcile(input: BillingMutationIdentity): Promise<BillingMutationReceipt>;
}
