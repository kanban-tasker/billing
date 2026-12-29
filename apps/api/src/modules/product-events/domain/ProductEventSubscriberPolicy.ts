import type { ProductEventSubscriber } from './ProductEventTypes.js';

export function matchingProductEventSubscribers(
  subscribers: ProductEventSubscriber[],
  productCode: string,
  eventType: string
): ProductEventSubscriber[] {
  return subscribers.filter((subscriber) =>
    subscriber.enabled &&
    subscriber.productCode === productCode &&
    (subscriber.eventTypes.length === 0 || subscriber.eventTypes.includes(eventType))
  );
}
