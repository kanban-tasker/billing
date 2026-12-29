import type { BillingProvider } from '@billing/types';

export interface ReconciliationCreateInput {
  provider: BillingProvider;
  repair?: boolean | undefined;
}
