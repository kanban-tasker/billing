import type {
  BillingProviderAdapter,
  CreateCheckoutSessionInput,
  CreateProviderCustomerInput,
  ProviderReconciliationSnapshot,
  VerifiedProviderEvent
} from '@billing/core';
import { badRequest } from '../../../../http/errors.js';

export class GooglePlayProviderAdapter implements BillingProviderAdapter {
  readonly provider = 'google_play' as const;

  async findOrCreateCustomer(input: CreateProviderCustomerInput): Promise<string> {
    return `google-play-account-${input.billingAccountId}`;
  }

  async createCheckoutSession(_input: CreateCheckoutSessionInput): Promise<never> {
    badRequest('Google Play purchases must be started in the Android app with Play Billing.');
  }

  async createPortalSession(): Promise<never> {
    badRequest('Google Play does not provide a Billing-managed customer portal URL.');
  }

  async verifyWebhook(): Promise<VerifiedProviderEvent> {
    badRequest('Google Play RTDN must be submitted to the authenticated /google-play/rtdn endpoint.');
  }

  async listReconciliationSnapshots(): Promise<ProviderReconciliationSnapshot[]> {
    return [];
  }
}
