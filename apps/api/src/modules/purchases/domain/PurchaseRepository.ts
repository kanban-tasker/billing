import type { PurchaseFulfillmentInput, PurchaseFulfillmentResult } from './PurchaseFulfillment.js';
import type { PurchaseDto } from '@billing/types';
import type { PurchaseCompleteInput, PurchaseLifecycleInput } from '../application/PurchaseDtos.js';

export interface PurchaseListFilters {
  billingAccountId?: number | undefined;
  externalAccountId?: string | undefined;
  search?: string | undefined;
  productCode?: string | undefined;
  planCode?: string | undefined;
  status?: string | undefined;
}

export interface PurchaseRepository {
  fulfillCheckout(input: PurchaseFulfillmentInput): Promise<PurchaseFulfillmentResult>;
  listRecent(filters?: PurchaseListFilters): Promise<PurchaseDto[]>;
  findById(id: string | number): Promise<PurchaseDto | null>;
  findByProviderSession(provider: string, providerCheckoutSessionId: string, providerEnvironment?: string): Promise<PurchaseDto | null>;
  findByProviderPayment(provider: string, input: { providerPaymentIntentId?: string | null | undefined; providerChargeId?: string | null | undefined }): Promise<PurchaseDto | null>;
  upsertCompleted(input: PurchaseCompleteInput): Promise<PurchaseDto>;
  applyLifecycleEvent(input: PurchaseLifecycleInput): Promise<PurchaseDto | null>;
}
