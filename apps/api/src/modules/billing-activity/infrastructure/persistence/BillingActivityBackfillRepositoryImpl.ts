import { creditGrantActivity } from '../../../usage/application/CreditGrantHistory.js';
import { toCreditGrant } from '../../../usage/infrastructure/persistence/UsageMappers.js';
import { categoryToActivityType, isGrantEntry } from '../../domain/TimelineProjection.js';
import type { BillingActivityType, BillingProvider } from '@billing/types';
import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { parseJson } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import { publicRunMetadata } from '../../../reconciliation/infrastructure/persistence/RunMetadata.js';
import type { BillingActivityInput } from '../../application/BillingActivityDtos.js';
import type { BillingActivityBackfillRepository } from '../../domain/BillingActivityBackfillRepository.js';

@injectable()
export class BillingActivityBackfillRepositoryImpl implements BillingActivityBackfillRepository {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  async collect(): Promise<Record<string, BillingActivityInput[]>> {
    return {
      checkout_sessions: await this.checkoutSessions(),
      subscriptions: await this.subscriptions(),
      purchases: await this.purchases(),
      purchase_events: await this.purchaseEvents(),
      payment_attempts: await this.paymentAttempts(),
      provider_events: await this.providerEvents(),
      reconciliation_runs: await this.reconciliationRuns(),
      credit_grants: await this.missingGrants(),
      timeline_events: await this.timelineEvents()
    };
  }

  private async checkoutSessions(): Promise<BillingActivityInput[]> {
    const rows = await this.db('billing_checkout_sessions as session')
      .leftJoin('billing_accounts as account', 'account.id', 'session.billing_account_id')
      .select('session.*', 'account.external_account_id as external_account_id')
      .orderBy('session.updated_at', 'desc');
    return rows.map((row) => ({
      dedupeKey: `checkout-session:${String(row.id)}`,
      productCode: nullableString(row.product_code),
      billingAccountId: nullableNumber(row.billing_account_id),
      externalAccountId: nullableString(row.external_account_id),
      planCode: nullableString(row.plan_code),
      provider: provider(row.provider),
      activityType: 'checkout',
      eventType: `checkout.${String(row.status ?? 'unknown')}`,
      title: `Checkout ${String(row.status ?? 'recorded')}`,
      summary: `Checkout session for ${String(row.plan_code ?? 'unknown plan')} is ${String(row.status ?? 'unknown')}.`,
      status: String(row.status ?? 'recorded'),
      severity: severityForStatus(row.status),
      providerResourceId: nullableString(row.provider_session_id),
      relatedResourceType: 'checkout_session',
      relatedResourceId: row.id,
      occurredAt: dateFrom(row.updated_at),
      metadata: parseJson(row.request_json, {})
    }));
  }

  private async subscriptions(): Promise<BillingActivityInput[]> {
    const rows = await this.db('billing_subscriptions as subscription')
      .leftJoin('billing_accounts as account', 'account.id', 'subscription.billing_account_id')
      .select('subscription.*', 'account.external_account_id as external_account_id')
      .orderBy('subscription.updated_at', 'desc');
    return rows.map((row) => ({
      dedupeKey: `subscription:${String(row.id)}:${String(row.status ?? 'unknown')}`,
      productCode: nullableString(row.product_code),
      billingAccountId: nullableNumber(row.billing_account_id),
      externalAccountId: nullableString(row.external_account_id),
      planCode: nullableString(row.plan_code),
      provider: provider(row.provider),
      activityType: 'subscription',
      eventType: `subscription.${String(row.status ?? 'unknown')}`,
      title: `Subscription ${String(row.status ?? 'recorded')}`,
      summary: `Subscription for ${String(row.plan_code ?? 'unknown plan')} is ${String(row.status ?? 'unknown')}.`,
      status: String(row.status ?? 'recorded'),
      severity: severityForStatus(row.status),
      providerResourceId: nullableString(row.provider_subscription_id),
      relatedResourceType: 'subscription',
      relatedResourceId: row.id,
      occurredAt: dateFrom(row.updated_at),
      metadata: parseJson(row.metadata_json, {})
    }));
  }

  private async purchases(): Promise<BillingActivityInput[]> {
    const rows = await this.db('billing_purchases as purchase')
      .leftJoin('billing_accounts as account', 'account.id', 'purchase.billing_account_id')
      .select('purchase.*', 'account.external_account_id as external_account_id')
      .orderBy('purchase.updated_at', 'desc');
    return rows.map((row) => ({
      dedupeKey: `purchase:${String(row.id)}:${String(row.status ?? 'unknown')}`,
      productCode: nullableString(row.product_code),
      billingAccountId: nullableNumber(row.billing_account_id),
      externalAccountId: nullableString(row.external_account_id),
      planCode: nullableString(row.plan_code),
      provider: provider(row.provider),
      activityType: 'capture',
      eventType: `purchase.${String(row.status ?? 'unknown')}`,
      title: `One-time purchase ${String(row.status ?? 'recorded')}`,
      summary: `One-time purchase for ${String(row.plan_code ?? 'unknown plan')} is ${String(row.status ?? 'unknown')}.`,
      status: String(row.status ?? 'recorded'),
      severity: severityForStatus(row.status),
      amount: nullableNumber(row.amount),
      currency: nullableString(row.currency),
      providerResourceId: nullableString(row.provider_checkout_session_id),
      relatedResourceType: 'purchase',
      relatedResourceId: row.id,
      occurredAt: dateFrom(row.updated_at),
      metadata: parseJson(row.metadata_json, {})
    }));
  }

  private async purchaseEvents(): Promise<BillingActivityInput[]> {
    const rows = await this.db('billing_purchase_events as event')
      .leftJoin('billing_purchases as purchase', 'purchase.id', 'event.purchase_id')
      .leftJoin('billing_accounts as account', 'account.id', 'purchase.billing_account_id')
      .select(
        'event.*',
        'purchase.product_code as product_code',
        'purchase.plan_code as plan_code',
        'purchase.billing_account_id as billing_account_id',
        'account.external_account_id as external_account_id'
      )
      .orderBy('event.updated_at', 'desc');
    return rows.map((row) => {
      const lifecycleType = String(row.lifecycle_type ?? 'payment') as BillingActivityType;
      return {
        dedupeKey: `purchase-event:${String(row.id)}`,
        productCode: nullableString(row.product_code),
        billingAccountId: nullableNumber(row.billing_account_id),
        externalAccountId: nullableString(row.external_account_id),
        planCode: nullableString(row.plan_code),
        provider: provider(row.provider),
        activityType: lifecycleType,
        eventType: String(row.event_type ?? lifecycleType),
        title: `${titleCase(lifecycleType)} ${String(row.status ?? 'recorded')}`,
        summary: `${titleCase(lifecycleType)} provider status is ${String(row.status ?? 'unknown')}.`,
        status: canonicalLifecycleStatus(lifecycleType, row.status),
        severity: severityForStatus(row.status),
        amount: nullableNumber(row.amount),
        currency: nullableString(row.currency),
        providerResourceId: nullableString(row.provider_object_id),
        relatedResourceType: lifecycleType,
        relatedResourceId: row.id,
        occurredAt: dateFrom(row.updated_at),
        metadata: parseJson(row.metadata_json, {})
      };
    });
  }

  private async paymentAttempts(): Promise<BillingActivityInput[]> {
    const rows = await this.db('billing_payment_attempts as attempt')
      .leftJoin('billing_accounts as account', 'account.id', 'attempt.billing_account_id')
      .select('attempt.*', 'account.external_account_id as external_account_id')
      .orderBy('attempt.updated_at', 'desc');
    return rows.map((row) => ({
      dedupeKey: `payment-attempt:${String(row.id)}:${String(row.status ?? 'unknown')}`,
      productCode: nullableString(row.product_code),
      billingAccountId: nullableNumber(row.billing_account_id),
      externalAccountId: nullableString(row.external_account_id),
      planCode: nullableString(row.plan_code),
      provider: provider(row.provider),
      activityType: 'invoice',
      eventType: `payment_attempt.${String(row.status ?? 'unknown')}`,
      title: row.product_code ? `Payment attempt ${String(row.status ?? 'recorded')}` : 'Unlinked provider payment attempt',
      summary: row.product_code
        ? `Payment attempt for ${String(row.plan_code ?? 'unknown plan')} is ${String(row.status ?? 'unknown')}.`
        : 'Provider sent a payment attempt that Billing could not link to a product/account.',
      status: String(row.status ?? 'recorded'),
      severity: severityForStatus(row.status),
      amount: nullableNumber(row.amount_due ?? row.amount_paid),
      currency: nullableString(row.currency),
      providerResourceId: nullableString(row.provider_invoice_id ?? row.provider_payment_intent_id),
      relatedResourceType: 'payment_attempt',
      relatedResourceId: row.id,
      occurredAt: dateFrom(row.attempted_at ?? row.updated_at),
      metadata: parseJson(row.metadata_json, {})
    }));
  }

  private async providerEvents(): Promise<BillingActivityInput[]> {
    const rows = await this.db('billing_provider_events').orderBy('received_at', 'desc');
    return rows.map((row) => ({
      dedupeKey: `${String(row.provider)}:webhook:${String(row.provider_event_id)}:${String(row.processing_status)}`,
      provider: provider(row.provider),
      activityType: 'webhook',
      eventType: String(row.event_type),
      title: `${String(row.event_type)} webhook ${String(row.processing_status)}`,
      summary: nullableString(row.error_message) ?? `Provider webhook ${String(row.processing_status)}.`,
      status: String(row.processing_status),
      severity: severityForStatus(row.processing_status),
      providerResourceId: nullableString(row.provider_event_id),
      relatedResourceType: 'provider_event',
      relatedResourceId: row.id,
      occurredAt: dateFrom(row.processed_at ?? row.received_at),
      metadata: {
        providerEventId: row.provider_event_id,
        eventType: row.event_type,
        attemptCount: row.attempt_count
      }
    }));
  }

  private async reconciliationRuns(): Promise<BillingActivityInput[]> {
    const rows = await this.db('billing_reconciliation_runs').orderBy('started_at', 'desc');
    return rows.map((row) => ({
      dedupeKey: `reconciliation:${String(row.id)}:${String(row.status ?? 'unknown')}`,
      provider: provider(row.provider),
      activityType: 'reconciliation',
      eventType: `reconciliation.${String(row.status ?? 'unknown')}`,
      title: `Reconciliation ${String(row.status ?? 'recorded')}`,
      summary: `${Number(row.drift_count ?? 0)} drift item(s), ${Number(row.repaired_count ?? 0)} repaired.`,
      status: String(row.status ?? 'recorded'),
      severity: Number(row.drift_count ?? 0) > 0 ? 'warning' : severityForStatus(row.status),
      relatedResourceType: 'reconciliation_run',
      relatedResourceId: row.id,
      occurredAt: dateFrom(row.completed_at ?? row.started_at),
      metadata: publicRunMetadata(row.metadata_json)
    }));
  }

  private async missingGrants(): Promise<BillingActivityInput[]> {
    // Never replay fulfillment or rebuild a quantity from free-form timeline text.
    const rows = await this.db('billing_credit_grants as g')
      .join('billing_accounts as a', join => {
        join.on('a.id', 'g.billing_account_id').andOn('a.product_code', 'g.product_code').onNull('a.deleted_at');
      })
      .whereNotExists(this.db('billing_activity_events as seen').select('seen.id')
        .where('seen.activity_type', 'credit_grant').where('seen.related_resource_type', 'credit_grant')
        .where('seen.product_code', this.db.ref('g.product_code')).where('seen.billing_account_id', this.db.ref('g.billing_account_id'))
        .whereRaw("seen.related_resource_id = cast(g.id as text) and seen.event_type = 'credit_grant.' || g.grant_type"))
      .select('g.*', 'a.external_account_id as external_account_id');
    return rows.map(row => {
      const grant = toCreditGrant(row);
      return { ...creditGrantActivity(grant), occurredAt: new Date(grant.createdAt), insertOnly: true };
    });
  }

  private async timelineEvents(): Promise<BillingActivityInput[]> {
    const events = await this.db('billing_account_timeline_events').orderBy('event_time', 'desc');
    const rows = events.filter(row => !isGrantEntry(row.category, row.event_type, row.related_resource_type, row.related_resource_id));
    return rows.map((row) => ({
      dedupeKey: [
        row.provider ?? 'billing',
        categoryToActivityType(String(row.category)),
        row.event_type,
        row.provider_resource_id ?? (row.related_resource_type && row.related_resource_id ? `${String(row.related_resource_type)}:${String(row.related_resource_id)}` : row.external_account_id ?? row.summary)
      ].map((part) => String(part).toLowerCase()).join(':'),
      productCode: nullableString(row.product_code),
      billingAccountId: nullableNumber(row.billing_account_id),
      externalAccountId: nullableString(row.external_account_id),
      provider: provider(row.provider),
      activityType: categoryToActivityType(String(row.category)),
      eventType: String(row.event_type),
      title: String(row.summary),
      summary: String(row.summary),
      status: String(row.event_type).includes('failed') ? 'failed' : 'processed',
      severity: severity(row.severity),
      providerResourceId: nullableString(row.provider_resource_id),
      relatedResourceType: nullableString(row.related_resource_type),
      relatedResourceId: nullableString(row.related_resource_id),
      providerDashboardUrl: nullableString(row.provider_dashboard_url),
      occurredAt: dateFrom(row.event_time),
      metadata: parseJson(row.metadata_json, {})
    }));
  }
}

function nullableString(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  return String(value);
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function provider(value: unknown): BillingProvider | null {
  return value === 'stripe' || value === 'paypal' || value === 'apple' || value === 'google_play' ? value : null;
}

function severity(value: unknown): 'info' | 'warning' | 'error' {
  return value === 'warning' || value === 'error' ? value : 'info';
}

function severityForStatus(value: unknown): 'info' | 'warning' | 'error' {
  const status = String(value ?? '').toLowerCase();
  if (status.includes('fail') || status.includes('error') || status === 'past_due' || status === 'unpaid') return 'error';
  if (status === 'incomplete' || status === 'manual_review' || status === 'disputed' || status === 'expired') return 'warning';
  return 'info';
}

function dateFrom(value: unknown): Date {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  const parsed = new Date(String(value ?? Date.now()));
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function titleCase(value: string): string {
  return value.slice(0, 1).toUpperCase() + value.slice(1).replaceAll('_', ' ');
}

function canonicalLifecycleStatus(lifecycleType: string, value: unknown): string {
  const status = String(value ?? '').toLowerCase();
  if (lifecycleType === 'refund' && (status === 'succeeded' || status === 'completed')) return 'refunded';
  return status || 'recorded';
}
