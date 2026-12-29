import type { BillingProvider, PurchaseStatus } from '@billing/types';

export interface PurchaseCompleteInput {
  billingAccountId: number;
  productCode: string;
  planCode: string;
  provider: BillingProvider;
  providerEnvironment?: 'default' | 'production' | 'sandbox' | 'test' | null | undefined;
  providerCheckoutSessionId: string;
  providerPaymentIntentId?: string | null | undefined;
  providerChargeId?: string | null | undefined;
  status: PurchaseStatus;
  priceVariantCode?: string | undefined;
  amount?: number | null | undefined;
  currency: string;
  metadata?: Record<string, unknown> | undefined;
}

export interface PurchaseLifecycleInput {
  provider: BillingProvider;
  providerEnvironment?: 'default' | 'production' | 'sandbox' | 'test' | null | undefined;
  providerEventId?: string | null | undefined;
  providerObjectId: string;
  providerPaymentIntentId?: string | null | undefined;
  providerChargeId?: string | null | undefined;
  lifecycleType: 'refund' | 'dispute' | 'payment';
  eventType: string;
  status: string;
  amount?: number | null | undefined;
  currency?: string | null | undefined;
  metadata?: Record<string, unknown> | undefined;
}
