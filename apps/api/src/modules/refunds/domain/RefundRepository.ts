import type { PurchaseLifecycleEventDto } from '@billing/types';

export interface LifecycleEventFilters {
  billingAccountId?: number | undefined;
  externalAccountId?: string | undefined;
  search?: string | undefined;
  productCode?: string | undefined;
  planCode?: string | undefined;
  status?: string | undefined;
}

export interface RefundRepository {
  list(filters?: LifecycleEventFilters): Promise<PurchaseLifecycleEventDto[]>;
}
