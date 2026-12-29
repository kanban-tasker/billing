import type { Knex } from 'knex';
import { config } from '../../../../config.js';
import { ProductEventDao } from '../../../product-events/infrastructure/persistence/ProductEventDao.js';
import type { PublishProductEventInput } from '../../../product-events/domain/ProductEventTypes.js';
import { matchingProductEventSubscribers } from '../../../product-events/domain/ProductEventSubscriberPolicy.js';

export async function persistRecoveryEvent(db: Knex.Transaction, event: PublishProductEventInput): Promise<{eventId:string;created:boolean} | null> {
  if (!config.productEvents.enabled) return null;
  const subscribers = config.productEvents.subscribers;
  const inserted = await new ProductEventDao(db).insertEventWithDeliveriesInTransaction(db,event,
    matchingProductEventSubscribers(subscribers,event.productCode,event.eventType),config.productEvents.delivery.maxAttempts);
  return {eventId:inserted.event.eventId,created:inserted.created};
}
