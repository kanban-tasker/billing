import type { ProductEventSubscriber } from './ProductEventTypes.js';

export interface ProductEventOptions {
  enabled: boolean;
  delivery: {
    leaseRenewalMs?: number;
    batchSize: number;
    maxAttempts: number;
    retryBackoffMs: number;
  };
  subscribers: ProductEventSubscriber[];
}
