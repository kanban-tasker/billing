import type { PurchaseDto } from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { PurchaseListFilters, PurchaseRepository } from '../domain/PurchaseRepository.js';

@injectable()
export class PurchaseService {
  constructor(@inject(TYPES.PurchaseRepository) private readonly purchases: PurchaseRepository) {}

  listRecent(filters?: PurchaseListFilters): Promise<PurchaseDto[]> {
    return this.purchases.listRecent(filters);
  }
}
