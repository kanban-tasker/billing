import type { CreateCheckoutSessionInput, CreateProviderCustomerInput } from '@billing/core';
import type { BillingProvider } from '@billing/types';

export interface CheckoutCreation {
  productCode: string;
  billingAccountId: number;
  accountGeneration: number;
  provider: BillingProvider;
  environment: string;
  customer: CreateProviderCustomerInput;
  checkout: Omit<CreateCheckoutSessionInput, 'providerCustomerId' | 'idempotencyKey'>;
}

export interface RecoverableCheckout {
  id: number;
  identity: string;
  status: string;
  creation: CheckoutCreation;
}
