export type AccountDeletionProviderStep = {
  id: number;
  deletionOperationId: string;
  productCode: string;
  billingAccountId: number;
  accountGeneration: number;
  resourceId: number;
  provider: string;
  environment: string;
} & (
  | { kind: 'subscription.cancel'; request: { providerSubscriptionId: string; mode: 'immediate' } }
  | { kind: 'customer.anonymize'; request: { providerCustomerId: string; email: null; displayName: null } }
);

export interface AccountDeletionProviderResult {
  kind: 'canceled' | 'anonymized' | 'warning';
  provider: string;
  providerOperationId: string | null;
  providerSubscriptionId: string | null;
  status: string | null;
  warningCode: string | null;
}
