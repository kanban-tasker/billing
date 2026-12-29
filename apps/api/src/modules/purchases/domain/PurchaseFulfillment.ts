import type { EntitlementDto, PurchaseDto, UsageCreditGrantDto } from '@billing/types';
import type { PurchaseCompleteInput } from '../application/PurchaseDtos.js';
import type { UsageGrantInput } from '../../usage/application/UsageDtos.js';

export interface PurchaseFulfillmentInput {
  purchase: PurchaseCompleteInput;
  checkoutId: number | null;
  entitlements: EntitlementDto[];
  credit: UsageGrantInput | null;
  payment: { refundedAmount?: number | undefined; disputed?: boolean | undefined; fullyRefunded?: boolean | undefined };
}
export interface PurchaseFulfillmentResult {
  purchase: PurchaseDto;
  fulfilled: boolean;
  creditGrant: UsageCreditGrantDto | null;
  eventId: string | null;
}
