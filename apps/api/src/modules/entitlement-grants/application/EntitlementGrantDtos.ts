import type { EntitlementDto } from '@billing/types';

export interface PurchaseEntitlementGrantInput {
  billingAccountId: number;
  purchaseId: number;
  productCode: string;
  entitlements: EntitlementDto[];
}
