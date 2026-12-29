import type { ProductEventDelivery, ProductEventEnvelope, ProductEventSubscriber } from './ProductEventTypes.js';

export interface ProductEventDeliveryClient {
  deliver(
    delivery: ProductEventDelivery,
    envelope: ProductEventEnvelope,
    subscriber: ProductEventSubscriber,
    signal?: AbortSignal
  ): Promise<void>;
}
