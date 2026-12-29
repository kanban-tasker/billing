import { inject, injectable } from 'inversify';
import type { PurchaseLifecycleEventDto } from '@billing/types';
import { TYPES } from '../../../../di/types.js';
import { toPurchaseLifecycleEvent } from '../../../shared/mappers.js';
import type { LifecycleEventFilters, RefundRepository } from '../../domain/RefundRepository.js';
import { RefundDao } from './RefundDao.js';

@injectable()
export class RefundRepositoryImpl implements RefundRepository {
  constructor(@inject(TYPES.RefundDao) private readonly dao: RefundDao) {}

  async list(filters?: LifecycleEventFilters): Promise<PurchaseLifecycleEventDto[]> {
    return (await this.dao.list(filters)).map(toPurchaseLifecycleEvent);
  }
}
