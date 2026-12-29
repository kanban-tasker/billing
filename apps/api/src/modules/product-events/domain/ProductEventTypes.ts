import type { WorkLease } from '../../jobs/domain/WorkLease.js';
export const PRODUCT_EVENT_SCHEMA_VERSION = 1;

export type ProductEventType =
  | 'ai_credits.granted'
  | 'subscription.activated'
  | 'subscription.cancel_scheduled'
  | 'plan_access.changed';

export interface ProductEventSource {
  provider: string;
  resourceType: string;
  resourceId: string;
}

export interface ProductEventEnvelope {
  eventId: string;
  schemaVersion: number;
  productCode: string;
  accountId: string;
  eventType: ProductEventType;
  idempotencyKey: string;
  occurredAt: string;
  source: ProductEventSource;
  payload: Record<string, unknown>;
}

export interface ProductEventSubscriber {
  key: string;
  enabled: boolean;
  productCode: string;
  url: string;
  authMode: 'hmac' | 'entra';
  eventTypes: string[];
  hmacSecret?: string | undefined;
  entraScope?: string | undefined;
  entraAudience?: string | undefined;
}

export interface PublishProductEventInput {
  productCode: string;
  billingAccountId: number;
  eventType: ProductEventType;
  idempotencyKey: string;
  source: ProductEventSource;
  payload: Record<string, unknown>;
  occurredAt?: Date | undefined;
}

export interface StoredProductEvent {
  id: number;
  eventId: string;
  schemaVersion: number;
  productCode: string;
  billingAccountId: number | null;
  externalAccountId: string;
  eventType: ProductEventType;
  idempotencyKey: string;
  occurredAt: Date;
  sourceProvider: string;
  sourceResourceType: string;
  sourceResourceId: string;
  payload: Record<string, unknown>;
}

export interface ProductEventDelivery {
  claim: WorkLease;
  id: number;
  productEventId: number;
  subscriberKey: string;
  subscriberUrl: string;
  authMode: 'hmac' | 'entra';
  status: string;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: Date;
  event: StoredProductEvent;
}
