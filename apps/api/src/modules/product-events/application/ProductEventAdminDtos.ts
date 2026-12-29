export interface ProductEventFilters {
  productCode?: string;
  billingAccountId?: number;
  externalAccountId?: string;
  eventType?: string;
  provider?: string;
  sourceResourceId?: string;
  search?: string;
  limit?: number;
}

export interface ProductEventDeliveryFilters extends ProductEventFilters {
  subscriberKey?: string;
  status?: string;
  productEventId?: number;
}
