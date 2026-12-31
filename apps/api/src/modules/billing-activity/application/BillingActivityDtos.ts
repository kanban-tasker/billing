import type { BillingActivityType, BillingProvider } from '@billing/types';

export interface BillingActivityInput {
  /** A backfill must never overwrite a live activity that won a concurrent insert. */
  insertOnly?: boolean;
  dedupeKey?: string | undefined;
  productCode?: string | null | undefined;
  billingAccountId?: number | null | undefined;
  externalAccountId?: string | null | undefined;
  planCode?: string | null | undefined;
  provider?: BillingProvider | null | undefined;
  activityType: BillingActivityType;
  eventType: string;
  title: string;
  summary?: string | null | undefined;
  status?: string | undefined;
  severity?: 'info' | 'warning' | 'error' | undefined;
  amount?: number | null | undefined;
  currency?: string | null | undefined;
  providerResourceId?: string | null | undefined;
  relatedResourceType?: string | null | undefined;
  relatedResourceId?: string | number | null | undefined;
  providerDashboardUrl?: string | null | undefined;
  occurredAt?: Date | undefined;
  metadata?: unknown;
}

export interface BillingActivityFilters {
  productCode?: string | undefined;
  billingAccountId?: number | undefined;
  externalAccountId?: string | undefined;
  planCode?: string | undefined;
  provider?: BillingProvider | undefined;
  activityType?: BillingActivityType | undefined;
  status?: string | undefined;
  search?: string | undefined;
  limit?: number | undefined;
}
