import type { BillingProviderAdapter } from '@billing/core';

export interface BillingProviderRegistry {
  isEnabled(provider: string): boolean;
  getProvider(provider: string): BillingProviderAdapter;
}
