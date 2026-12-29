import { inject, injectable } from 'inversify';
import type { PurchaseLifecycleEventDto } from '@billing/types';
import { TYPES } from '../../../../di/types.js';
import { toPurchaseLifecycleEvent } from '../../../shared/mappers.js';
import type { LifecycleEventFilters } from '../../../refunds/domain/RefundRepository.js';
import type { DisputeRepository } from '../../domain/DisputeRepository.js';
import { DisputeDao } from './DisputeDao.js';

@injectable()
export class DisputeRepositoryImpl implements DisputeRepository {
  constructor(@inject(TYPES.DisputeDao) private readonly dao: DisputeDao) {}

  async list(filters?: LifecycleEventFilters): Promise<PurchaseLifecycleEventDto[]> {
    return (await this.dao.list(filters)).map(toPurchaseLifecycleEvent);
  }
}
