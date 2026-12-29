import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { SubscriptionListFilters, SubscriptionRepository } from '../domain/SubscriptionRepository.js';

@injectable()
export class SubscriptionService {
  constructor(@inject(TYPES.SubscriptionRepository) private readonly subscriptions: SubscriptionRepository) {}

  listRecent(filters?: SubscriptionListFilters) {
    return this.subscriptions.listRecent(filters);
  }
}
