import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { LoggerService } from '../../../logging/LoggerService.js';
import { safeErrorMetadata } from '../../../telemetry/SafeTelemetry.js';
import type { JobQueue } from '../../jobs/domain/JobQueue.js';
import type { ProductEventDeliveryClient } from '../domain/ProductEventDeliveryClient.js';
import type { ProductEventOptions } from '../domain/ProductEventOptions.js';
import { matchingProductEventSubscribers } from '../domain/ProductEventSubscriberPolicy.js';
import {
  type ProductEventDelivery,
  type ProductEventEnvelope,
  type PublishProductEventInput
} from '../domain/ProductEventTypes.js';
import type { ProductEventRepository } from '../domain/ProductEventRepository.js';
import { RenewableWork } from '../../jobs/application/RenewableWork.js';
import { LeaseLostError } from '../../jobs/domain/WorkLease.js';
import type { ProductEventDeliveryDto, ProductEventDto } from '@billing/types';
import type { ProductEventDeliveryFilters, ProductEventFilters } from './ProductEventAdminDtos.js';

@injectable()
export class ProductEventService {
  private stopping = false;
  private leases: RenewableWork | undefined;

  stop(): void { this.stopping = true; }
  abort(): void { this.leases?.abort(); }
  constructor(
    @inject(TYPES.ProductEventRepository) private readonly dao: ProductEventRepository,
    @inject(TYPES.JobQueue) private readonly jobs: JobQueue,
    @inject(TYPES.LoggerService) private readonly logger: LoggerService,
    @inject(TYPES.ProductEventOptions) private readonly options: ProductEventOptions,
    @inject(TYPES.ProductEventDeliveryClient) private readonly deliveryClient: ProductEventDeliveryClient
  ) {}

  async publish(input: PublishProductEventInput): Promise<void> {
    if (!this.options.enabled) return;
    const subscribers = matchingProductEventSubscribers(this.options.subscribers, input.productCode, input.eventType);
    if (subscribers.length === 0) {
      this.logger.debug('No product-event subscribers matched.', {
        productCode: input.productCode,
        eventType: input.eventType
      });
      return;
    }

    const result = await this.dao.insertEventWithDeliveries(input, subscribers, this.options.delivery.maxAttempts);
    if (!result.created) {
      this.logger.debug('Product event already exists.', {
        productCode: input.productCode,
        eventType: input.eventType,
        idempotencyKey: input.idempotencyKey
      });
      return;
    }

    this.logger.info('Product event queued.', {
      eventId: result.event.eventId,
      productCode: input.productCode,
      eventType: input.eventType,
      deliveryCount: result.deliveryCount
    });
    await this.wakeDelivery(result.event.eventId);
  }

  async wakeDelivery(eventId: string): Promise<void> {
    try {
      await this.jobs.enqueue({
        jobType: 'product-events.deliver',
        jobId: `product-events.deliver:${eventId}`,
        payload: { eventId }
      });
    } catch (error) {
      this.logger.warn('Product event wake-up could not be queued; the delivery sweep will recover it.', {
        eventId,
        outcome: 'failed',
        ...safeErrorMetadata(error)
      });
    }
  }

  async listEvents(filters: ProductEventFilters = {}): Promise<ProductEventDto[]> {
    return this.dao.listEvents(filters);
  }

  async listDeliveries(filters: ProductEventDeliveryFilters = {}): Promise<ProductEventDeliveryDto[]> {
    return this.dao.listDeliveries(filters);
  }

  listDeliveriesForEvent(productEventId: number, filters: ProductEventDeliveryFilters = {}): Promise<ProductEventDeliveryDto[]> {
    return this.listDeliveries({ ...filters, productEventId });
  }

  async deliverDue(workerId: string): Promise<number> {
    if (!this.options.enabled) return 0;
    this.leases ??= new RenewableWork(this.options.delivery.leaseRenewalMs ?? 30_000);
    let delivered = 0;
    for (let index = 0; index < this.options.delivery.batchSize && !this.stopping; index++) {
      const [delivery] = await this.dao.claimDueDeliveries(workerId, 1);
      if (!delivery) break;
      try {
        await this.leases.run(() => this.dao.renew(delivery), signal => this.deliver(delivery, signal));
        if (!await this.dao.markDelivered(delivery)) throw new LeaseLostError();
        delivered += 1;
      } catch (error) {
        if (error instanceof LeaseLostError) {
          this.logger.warn('Delivery ownership was lost.', { eventId: delivery.event.eventId, outcome: 'lease-lost' });
          continue;
        }
        const nextAttemptAt = nextAttempt(delivery.attempts, this.options.delivery.retryBackoffMs);
        const owned = await this.dao.markFailed(delivery, error, nextAttemptAt);
        this.logger.warn('Product event delivery did not complete.', {
          eventId: delivery.event.eventId, subscriberKey: delivery.subscriberKey,
          outcome: owned ? 'failed' : 'lease-lost', ...safeErrorMetadata(error)
        });
        // The persisted due timestamp is authoritative; wake-up jobs are unnecessary for retry.
      }
    }
    return delivered;
  }

  private async deliver(delivery: ProductEventDelivery, signal: AbortSignal): Promise<void> {
    const envelope = toEnvelope(delivery);

    // A queued delivery may outlive a configuration change. Rotate credentials
    // only for the same approved recipient, never redirect an old event.
    const eligible = matchingProductEventSubscribers(this.options.subscribers, envelope.productCode, envelope.eventType);
    const subscriber = eligible.find(item => item.key === delivery.subscriberKey);
    if (!subscriber || subscriber.url !== delivery.subscriberUrl || subscriber.authMode !== delivery.authMode) {
      throw new Error('Queued delivery no longer matches an enabled product subscriber.');
    }

    await this.deliveryClient.deliver(delivery, envelope, subscriber, signal);
  }
}

function toEnvelope(delivery: ProductEventDelivery): ProductEventEnvelope {
  return {
    eventId: delivery.event.eventId,
    schemaVersion: delivery.event.schemaVersion,
    productCode: delivery.event.productCode,
    accountId: delivery.event.externalAccountId,
    eventType: delivery.event.eventType,
    idempotencyKey: delivery.event.idempotencyKey,
    occurredAt: delivery.event.occurredAt.toISOString(),
    source: {
      provider: delivery.event.sourceProvider,
      resourceType: delivery.event.sourceResourceType,
      resourceId: delivery.event.sourceResourceId
    },
    payload: delivery.event.payload
  };
}

function nextAttempt(attempts: number, retryBackoffMs: number): Date {
  const exponent = Math.max(0, attempts - 1);
  const delay = Math.min(600_000, retryBackoffMs * (2 ** exponent));
  return new Date(Date.now() + delay);
}
