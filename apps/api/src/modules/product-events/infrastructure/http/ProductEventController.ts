import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import { TYPES } from '../../../../di/types.js';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { ProductEventService } from '../../application/ProductEventService.js';
import type { ProductEventDeliveryFilters, ProductEventFilters } from '../../application/ProductEventAdminDtos.js';

@injectable()
export class ProductEventController {
  constructor(@inject(TYPES.ProductEventService) private readonly productEvents: ProductEventService) {}

  listEvents = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.productEvents.listEvents(eventFiltersFromQuery(req.query)) });
  };

  listDeliveries = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.productEvents.listDeliveries(deliveryFiltersFromQuery(req.query)) });
  };

  listDeliveriesForEvent = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({
      items: await this.productEvents.listDeliveriesForEvent(Number(req.params.id), deliveryFiltersFromQuery(req.query))
    });
  };
}

function eventFiltersFromQuery(query: AdminRequest['query']): ProductEventFilters {
  const filters: ProductEventFilters = {};
  const productCode = stringQuery(query.productCode);
  const billingAccountId = numberQuery(query.billingAccountId);
  const externalAccountId = stringQuery(query.externalAccountId);
  const eventType = stringQuery(query.eventType);
  const provider = stringQuery(query.provider);
  const sourceResourceId = stringQuery(query.sourceResourceId);
  const search = stringQuery(query.search);
  const limit = numberQuery(query.limit);
  if (productCode !== undefined) filters.productCode = productCode;
  if (billingAccountId !== undefined) filters.billingAccountId = billingAccountId;
  if (externalAccountId !== undefined) filters.externalAccountId = externalAccountId;
  if (eventType !== undefined) filters.eventType = eventType;
  if (provider !== undefined) filters.provider = provider;
  if (sourceResourceId !== undefined) filters.sourceResourceId = sourceResourceId;
  if (search !== undefined) filters.search = search;
  if (limit !== undefined) filters.limit = limit;
  return filters;
}

function deliveryFiltersFromQuery(query: AdminRequest['query']): ProductEventDeliveryFilters {
  const filters: ProductEventDeliveryFilters = { ...eventFiltersFromQuery(query) };
  const subscriberKey = stringQuery(query.subscriberKey);
  const status = stringQuery(query.status);
  if (subscriberKey !== undefined) filters.subscriberKey = subscriberKey;
  if (status !== undefined) filters.status = status;
  return filters;
}

function stringQuery(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function numberQuery(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
