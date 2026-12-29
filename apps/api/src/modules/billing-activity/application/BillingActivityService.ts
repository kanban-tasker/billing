import type { BillingActivityDto } from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { BillingActivityRepository } from '../domain/BillingActivityRepository.js';
import type { BillingActivityFilters, BillingActivityInput } from './BillingActivityDtos.js';

@injectable()
export class BillingActivityService {
  constructor(@inject(TYPES.BillingActivityRepository) private readonly activity: BillingActivityRepository) {}

  record(input: BillingActivityInput): Promise<BillingActivityDto> {
    return this.activity.record(input);
  }

  list(filters: BillingActivityFilters): Promise<BillingActivityDto[]> {
    return this.activity.list(filters);
  }
}
