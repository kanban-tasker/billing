import type { BillingActivityDto } from '@billing/types';
import type { BillingActivityFilters, BillingActivityInput } from '../application/BillingActivityDtos.js';

export interface BillingActivityRepository {
  record(input: BillingActivityInput): Promise<BillingActivityDto>;
  list(filters: BillingActivityFilters): Promise<BillingActivityDto[]>;
}
