import type { BillingProvider } from '@billing/types';

export interface PaymentAttemptInput {
  billingAccountId?: number | null | undefined;
  productCode?: string | null | undefined;
  planCode?: string | null | undefined;
  provider: BillingProvider;
  providerInvoiceId?: string | null | undefined;
  providerPaymentIntentId?: string | null | undefined;
  providerSubscriptionId?: string | null | undefined;
  status: string;
  amountDue?: number | null | undefined;
  amountPaid?: number | null | undefined;
  currency?: string | null | undefined;
  failureReason?: string | null | undefined;
  attemptedAt?: Date | null | undefined;
  metadata?: unknown;
}

export interface PaymentAttemptFilters {
  billingAccountId?: number | undefined;
  externalAccountId?: string | undefined;
  search?: string | undefined;
  productCode?: string | undefined;
  planCode?: string | undefined;
  status?: string | undefined;
}
