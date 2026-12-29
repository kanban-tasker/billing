import type { BillingActivityInput } from '../application/BillingActivityDtos.js';

export interface BillingActivityBackfillRepository {
  collect(): Promise<Record<string, BillingActivityInput[]>>;
}
