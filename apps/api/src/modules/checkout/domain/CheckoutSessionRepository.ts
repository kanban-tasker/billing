import type { CheckoutCreation, RecoverableCheckout } from './CheckoutCreation.js';
import type { BillingProvider, CheckoutMode } from '@billing/types';

export interface CheckoutSessionCreateInput {
  checkoutRequestId: string;
  billingAccountId: number;
  productCode: string;
  planCode: string;
  provider: BillingProvider;
  priceVariantCode: string;
  currency: string;
  checkoutMode: CheckoutMode;
  callerIdempotencyKey?: string | null | undefined;
  requestHash: string;
  providerIdempotencyKey: string;
  request: unknown;
  creation?: CheckoutCreation | undefined;
}

export interface CheckoutSessionProviderUpdate {
  providerSessionId: string;
  checkoutUrl: string;
  expiresAt?: Date | null | undefined;
}

export interface CheckoutSessionRepository {
  findRecoverable(id: number): Promise<RecoverableCheckout | null>;
  list(filters?: {
    productCode?: string | undefined;
    status?: string | undefined;
    externalAccountId?: string | undefined;
    search?: string | undefined;
  }): Promise<Record<string, unknown>[]>;
  findByIdempotencyKey(productCode: string, callerIdempotencyKey: string): Promise<Record<string, unknown> | null>;
  findByProviderSession(provider: string, providerSessionId: string): Promise<Record<string, unknown> | null>;
  create(input: CheckoutSessionCreateInput): Promise<Record<string, unknown>>;
  markCreated(id: number, input: CheckoutSessionProviderUpdate): Promise<Record<string, unknown>>;
  markCompleted(id: number): Promise<Record<string, unknown>>;
  markFailed(id: number, error: unknown): Promise<void>;
  markExpired(id: number): Promise<Record<string, unknown>>;
  markExpiredCandidates(now: Date): Promise<number>;
}
