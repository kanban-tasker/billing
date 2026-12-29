import type { BillingProvider } from '@billing/types';

export interface TimelineEventInput {
  deduplicationKey?: string | undefined;
  productCode: string;
  billingAccountId?: number | null | undefined;
  externalAccountId?: string | null | undefined;
  category: string;
  eventType: string;
  provider?: BillingProvider | null | undefined;
  providerResourceId?: string | null | undefined;
  relatedResourceType?: string | null | undefined;
  relatedResourceId?: string | number | null | undefined;
  providerDashboardUrl?: string | null | undefined;
  severity?: 'info' | 'warning' | 'error' | undefined;
  summary: string;
  metadata?: unknown;
}

export interface TimelineFilters {
  productCode?: string | undefined;
  externalAccountId?: string | undefined;
  billingAccountId?: number | undefined;
}
