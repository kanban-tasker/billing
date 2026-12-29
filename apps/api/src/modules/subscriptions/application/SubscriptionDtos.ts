export interface ProviderSubscriptionUpsertInput {
  provider: string;
  providerEnvironment?: 'default' | 'production' | 'sandbox' | 'test' | null;
  providerSubscriptionId: string;
  billingAccountId: number;
  productCode: string;
  planCode: string;
  status: string;
  currentPeriodStart?: Date | null;
  currentPeriodEnd?: Date | null;
  currentPeriodKey?: string | null;
  cancelAtPeriodEnd?: boolean;
  rawProviderStatus?: string;
  metadata?: unknown;
  lifecycleSourceResourceId?: string;
  lifecycleSourceResourceType?: string;
  replacesProviderSubscriptionId?: string;
  authoritative?: boolean;
}
