import type { EntitlementDto } from '@billing/types';
import type { PurchaseEntitlementGrantInput } from '../application/EntitlementGrantDtos.js';

export interface EntitlementGrantRepository {
  listForAccount(productCode: string, billingAccountId: number): Promise<EntitlementDto[]>;
  listForExternalAccount(productCode: string, accountId: string): Promise<EntitlementDto[]>;
  replaceForPurchase(input: PurchaseEntitlementGrantInput): Promise<EntitlementDto[]>;
  markForPurchase(input: { purchaseId: number; status: 'active' | 'revoked' | 'manual_review'; reason?: string | undefined }): Promise<void>;
}
