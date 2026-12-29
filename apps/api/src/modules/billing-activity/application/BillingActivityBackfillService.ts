import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { BillingActivityBackfillRepository } from '../domain/BillingActivityBackfillRepository.js';
import type { BillingActivityRepository } from '../domain/BillingActivityRepository.js';

export interface BillingActivityBackfillResult {
  recorded: number;
  sources: Record<string, number>;
}

@injectable()
export class BillingActivityBackfillService {
  constructor(
    @inject(TYPES.BillingActivityBackfillRepository) private readonly backfill: BillingActivityBackfillRepository,
    @inject(TYPES.BillingActivityRepository) private readonly activity: BillingActivityRepository
  ) {}

  async backfillActivity(): Promise<BillingActivityBackfillResult> {
    const sources = await this.backfill.collect();
    let recorded = 0;
    const sourceCounts: Record<string, number> = {};

    for (const [source, inputs] of Object.entries(sources)) {
      sourceCounts[source] = inputs.length;
      for (const input of inputs) {
        await this.activity.record(input);
        recorded += 1;
      }
    }

    return { recorded, sources: sourceCounts };
  }
}
