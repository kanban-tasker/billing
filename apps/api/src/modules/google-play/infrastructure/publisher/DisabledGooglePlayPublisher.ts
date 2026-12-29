import type {
  GooglePlayProductType,
  GooglePlayPublisher,
  GooglePlayPurchaseSnapshot,
  GooglePlayVoidedPurchase
} from '../../domain/GooglePlayPublisher.js';
import { GooglePlayPublisherError } from '../../domain/GooglePlayPublisher.js';

export class DisabledGooglePlayPublisher implements GooglePlayPublisher {
  getPurchase(_input: {
    packageName: string;
    productId: string | null;
    productType: GooglePlayProductType | null;
    purchaseToken: string;
  }): Promise<GooglePlayPurchaseSnapshot> {
    return Promise.reject(disabledError());
  }

  acknowledgeSubscription(_input: {
    packageName: string;
    productId: string;
    purchaseToken: string;
  }): Promise<void> {
    return Promise.reject(disabledError());
  }

  consumeProduct(_input: {
    packageName: string;
    productId: string;
    purchaseToken: string;
  }): Promise<void> {
    return Promise.reject(disabledError());
  }

  listVoidedPurchases(_input: {
    packageName: string;
    startTime?: Date;
  }): Promise<GooglePlayVoidedPurchase[]> {
    return Promise.reject(disabledError());
  }
}

function disabledError(): GooglePlayPublisherError {
  return new GooglePlayPublisherError(
    'Google Play Billing is disabled.',
    'google_play_disabled',
    false
  );
}
