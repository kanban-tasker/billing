import type { ProductEventDto, ProductEventDeliveryDto } from '@billing/types';
import type { ProductEventFilters, ProductEventDeliveryFilters } from '../application/ProductEventAdminDtos.js';
import type { PublishProductEventInput, ProductEventSubscriber, StoredProductEvent, ProductEventDelivery } from './ProductEventTypes.js';

export interface ProductEventRepository {
  insertEventWithDeliveries(input: PublishProductEventInput, subscribers: ProductEventSubscriber[], maxAttempts: number): Promise<{ event: StoredProductEvent; created: boolean; deliveryCount: number }>;
  listEvents(filters?: ProductEventFilters): Promise<ProductEventDto[]>;
  listDeliveries(filters?: ProductEventDeliveryFilters): Promise<ProductEventDeliveryDto[]>;
  claimDueDeliveries(workerId: string, limit: number): Promise<ProductEventDelivery[]>;
  renew(delivery: ProductEventDelivery): Promise<boolean>;
  markDelivered(delivery: ProductEventDelivery): Promise<boolean>;
  markFailed(delivery: ProductEventDelivery, error: unknown, nextAttemptAt: Date): Promise<boolean>;
}
