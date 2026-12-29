import { inject, injectable } from 'inversify';
import type { PurchaseLifecycleEventDto } from '@billing/types';
import { TYPES } from '../../../di/types.js';
import type { LifecycleEventFilters } from '../../refunds/domain/RefundRepository.js';
import type { DisputeRepository } from '../domain/DisputeRepository.js';

@injectable()
export class DisputeService {
  constructor(@inject(TYPES.DisputeRepository) private readonly disputes: DisputeRepository) {}

  list(filters?: LifecycleEventFilters): Promise<PurchaseLifecycleEventDto[]> {
    return this.disputes.list(filters);
  }
}
