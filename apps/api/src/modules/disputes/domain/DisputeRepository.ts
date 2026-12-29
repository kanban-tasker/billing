import type { PurchaseLifecycleEventDto } from '@billing/types';
import type { LifecycleEventFilters } from '../../refunds/domain/RefundRepository.js';

export interface DisputeRepository {
  list(filters?: LifecycleEventFilters): Promise<PurchaseLifecycleEventDto[]>;
}
