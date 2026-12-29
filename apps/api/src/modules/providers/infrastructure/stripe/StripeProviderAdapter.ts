import type {
  BillingProviderAdapter,
  CreateCheckoutSessionInput,
  CreatePortalSessionInput,
  CreateProviderCustomerInput,
  UpdateProviderCustomerContactInput,
  ProviderCheckoutFinalizationResult,
  ProviderCatalogItem,
  ProviderReconciliationSnapshot,
  VerifiedProviderEvent
} from '@billing/core';
import Stripe from 'stripe';
import { configService } from '../../../../config.js';
import { badRequest, serviceUnavailable } from '../../../../http/errors.js';
import { stripeSubscriptionLifecycle } from './StripeSubscriptionLifecycle.js';
import { StripeEventPolicy } from './StripeEventPolicy.js';
import { CheckoutStatementLabel } from '../../../checkout/domain/CheckoutStatementLabel.js';

function stripeObjectMetadata(event: Stripe.Event): Record<string, string> {
  const object = event.data.object as { metadata?: Record<string, string> | null };

  return object.metadata ?? {};
}

export class StripeProviderAdapter implements BillingProviderAdapter {
  readonly provider = 'stripe' as const;
  private readonly stripe: Stripe;

  constructor(stripeClient?: Stripe) {
    if (stripeClient) {
      this.stripe = stripeClient;

      return;
    }

    const secretKey = configService.getOptionalString('stripe.secretKey');

    if (!secretKey) {
      throw new Error('stripe.secretKey is required when Stripe is enabled.');
    }

    this.stripe = new Stripe(secretKey);
  }

  async findOrCreateCustomer(input: CreateProviderCustomerInput): Promise<string> {
    if (input.existingCustomerId) {
      try {
        const customer = await this.stripe.customers.retrieve(input.existingCustomerId);

        if (!customer.deleted && this.matchesCustomer(customer, input))
          return this.refreshCustomer(customer, input);
      } catch (error) {
        if (!(error instanceof Stripe.errors.StripeInvalidRequestError && error.code === 'resource_missing'))
          throw error;
      }
    }

    const productCode = input.metadata?.product_code;
    const accountId = input.metadata?.account_id;

    const baseQuery =
      productCode && accountId
        ? `metadata['billing_account_id']:'${input.billingAccountId}' AND metadata['product_code']:'${searchValue(productCode)}' AND metadata['account_id']:'${searchValue(accountId)}'`
        : `metadata['billing_account_id']:'${input.billingAccountId}'`;

    const generation = input.metadata?.account_generation;

    const query =
      generation && generation !== '1'
        ? `${baseQuery} AND metadata['account_generation']:'${searchValue(generation)}'`
        : baseQuery;

    const existing = await this.stripe.customers.search({ query, limit: 1 });
    const first = existing.data[0];

    if (first && this.matchesCustomer(first, input))
      return this.refreshCustomer(first, input);

    const createParams: Stripe.CustomerCreateParams = {
      metadata: {
        billing_account_id: String(input.billingAccountId),
        ...input.metadata
      }
    };

    if (input.email)
      createParams.email = input.email;

    if (input.displayName)
      createParams.name = input.displayName;

    const customer = await this.stripe.customers.create(
      createParams,
      input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined
    );

    return customer.id;
  }

  private matchesCustomer(customer: Stripe.Customer, input: CreateProviderCustomerInput): boolean {
    const expected: Record<string, string> = { billing_account_id: String(input.billingAccountId), ...input.metadata };

    for (const key of ['billing_account_id', 'product_code', 'account_id', 'account_generation']) {
      const value = expected[key];

      if (!value || (key === 'account_generation' && value === '1' && !customer.metadata[key]))
        continue;

      if (customer.metadata[key] !== value)
        return false;
    }

    return true;
  }

  private async refreshCustomer(customer: Stripe.Customer, input: CreateProviderCustomerInput): Promise<string> {
    const updates: Stripe.CustomerUpdateParams = {};

    if (input.email && customer.email !== input.email)
      updates.email = input.email;

    if (input.displayName && customer.name !== input.displayName)
      updates.name = input.displayName;

    if (Object.keys(updates).length)
      await this.stripe.customers.update(customer.id, updates);

    return customer.id;
  }

  async updateCustomerContact(input: UpdateProviderCustomerContactInput): Promise<void> {
    const updates: Stripe.CustomerUpdateParams = {};

    if (input.email !== undefined) {
      updates.email = input.email ?? `deleted+${input.providerCustomerId}@deleted.invalid`;
    }

    if (input.displayName !== undefined) {
      updates.name = input.displayName ?? 'Deleted account';
    }

    if (Object.keys(updates).length === 0)
      return;

    if (input.idempotencyKey) {
      await this.stripe.customers.update(input.providerCustomerId, updates, { idempotencyKey: input.idempotencyKey });
    } else {
      await this.stripe.customers.update(input.providerCustomerId, updates);
    }
  }

  async createCheckoutSession(input: CreateCheckoutSessionInput) {
    const paymentStatementLabel = CheckoutStatementLabel.validated(input.paymentStatementLabel);
    const params: Stripe.Checkout.SessionCreateParams = {
      mode: input.mode,
      customer: input.providerCustomerId,
      line_items: [{ price: input.providerPriceId, quantity: 1 }],
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      metadata: input.metadata,
      ...(input.mode === 'subscription'
        ? { subscription_data: { metadata: input.metadata } }
        : { payment_intent_data: {
          metadata: input.metadata,
          ...(paymentStatementLabel ? { statement_descriptor_suffix: paymentStatementLabel } : {})
        } })
    };

    let session: Stripe.Checkout.Session;

    try {
      session = await this.stripe.checkout.sessions.create(
        params,
        input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined
      );
    } catch (error) {
      if (
        error instanceof Stripe.errors.StripeInvalidRequestError &&
        error.code === 'resource_missing' &&
        error.param === 'line_items[0][price]'
      ) {
        badRequest('Configured Stripe price is unavailable. Refresh the provider price mapping and try again.');
      }

      throw error;
    }

    if (!session.url)
      badRequest('Stripe did not return a checkout URL.');

    return {
      provider: this.provider,
      checkoutUrl: session.url,
      providerSessionId: session.id,
      expiresAt: session.expires_at ? new Date(session.expires_at * 1000) : null
    };
  }

  async createPortalSession(input: CreatePortalSessionInput) {
    const session = await this.stripe.billingPortal.sessions.create({
      customer: input.providerCustomerId,
      return_url: input.returnUrl
    });

    return {
      provider: this.provider,
      portalUrl: session.url
    };
  }

  async finalizeCheckoutSession(input: {
    providerSessionId: string;
    mode: 'subscription' | 'payment';
  }): Promise<ProviderCheckoutFinalizationResult> {
    const session = await this.stripe.checkout.sessions.retrieve(input.providerSessionId, {
      expand: ['subscription', 'payment_intent', 'payment_intent.latest_charge']
    });

    if (input.mode === 'subscription') {
      const subscription = await this.retrieveSessionSubscription(session);
      const subscriptionLifecycle = subscription ? stripeSubscriptionLifecycle(subscription) : null;

      return {
        provider: this.provider,
        providerSessionId: input.providerSessionId,
        status: subscription?.status ?? session.status ?? 'open',
        raw: session,
        ...(subscription
          ? {
            subscription: {
              providerSubscriptionId: subscription.id,
              status: subscription.status,
              rawStatus: subscription.status,
              currentPeriodStart: subscriptionLifecycle?.currentPeriodStart ?? null,
              currentPeriodEnd: subscriptionLifecycle?.currentPeriodEnd ?? null,
              cancelAtPeriodEnd: subscriptionLifecycle?.cancelAtPeriodEnd ?? false,
              metadata: {
                ...(subscription.metadata ?? {}),
                checkout_session_id: session.id,
                stripe_customer_id:
                  typeof session.customer === 'string' ? session.customer : (session.customer?.id ?? null)
              }
            }
          }
          : {})
      };
    }

    let paymentIntent = session.payment_intent;

    if (typeof paymentIntent === 'string')
      paymentIntent = await this.stripe.paymentIntents.retrieve(paymentIntent, { expand: ['latest_charge'] });

    let charge = paymentIntent?.latest_charge;

    if (typeof charge === 'string')
      charge = await this.stripe.charges.retrieve(charge);

    if (session.payment_status === 'paid' && Number(session.amount_total) > 0 && !charge) {
      serviceUnavailable(
        'Stripe payment state is incomplete. Retry finalization later.',
        'billing_payment_state_unavailable'
      );
    }

    const paymentIntentId = typeof paymentIntent === 'string' ? paymentIntent : (paymentIntent?.id ?? null);

    const latestCharge =
      typeof paymentIntent === 'string'
        ? null
        : typeof paymentIntent?.latest_charge === 'string'
          ? paymentIntent.latest_charge
          : (paymentIntent?.latest_charge?.id ?? null);

    return {
      provider: this.provider,
      providerSessionId: input.providerSessionId,
      status: session.payment_status === 'paid' ? 'COMPLETED' : (session.status ?? 'open'),
      raw: session,
      ...(session.payment_status === 'paid'
        ? {
          capture: {
            providerPaymentIntentId: paymentIntentId ?? session.id,
            providerChargeId: latestCharge,
            status: 'COMPLETED',
            refundedAmount: charge?.amount_refunded ?? 0,
            fullyRefunded: charge?.refunded ?? false,
            disputed: charge?.disputed ?? false,
            amount: session.amount_total,
            currency: session.currency ?? undefined,
            raw: session
          }
        }
        : {})
    };
  }

  async verifyWebhook(payload: Buffer, signature: string): Promise<VerifiedProviderEvent> {
    const webhookSecret = configService.getOptionalString('stripe.webhookSecret');

    if (!webhookSecret) {
      throw new Error('stripe.webhookSecret is required for Stripe webhooks.');
    }

    let event: Stripe.Event;

    try {
      event = this.stripe.webhooks.constructEvent(payload, signature, webhookSecret);
    } catch (error) {
      if (error instanceof Stripe.errors.StripeSignatureVerificationError) {
        badRequest('Invalid Stripe webhook signature.');
      }

      throw error;
    }

    return {
      provider: this.provider,
      providerEventId: event.id,
      eventType: event.type,
      payload: event
    };
  }

  private async retrieveSessionSubscription(session: Stripe.Checkout.Session): Promise<Stripe.Subscription | null> {
    if (!session.subscription)
      return null;

    if (typeof session.subscription !== 'string')
      return session.subscription;

    return this.stripe.subscriptions.retrieve(session.subscription);
  }

  async syncCatalog(): Promise<ProviderCatalogItem[]> {
    const prices = await this.stripe.prices.list({ active: true, expand: ['data.product'], limit: 100 });

    return prices.data.map((price) => ({
      provider: this.provider,
      providerProductId: typeof price.product === 'string' ? price.product : price.product.id,
      providerPriceId: price.id,
      lookupKey: price.lookup_key,
      currency: price.currency,
      unitAmount: price.unit_amount,
      active: price.active,
      metadata: Object.fromEntries(Object.entries(price.metadata ?? {}).map(([key, value]) => [key, String(value)]))
    }));
  }

  async listReconciliationSnapshots(
    input: { createdAfter?: Date | undefined; limit?: number | undefined } = {}
  ): Promise<ProviderReconciliationSnapshot[]> {
    const limit = input.limit ?? 100;
    const created = input.createdAfter ? { gte: Math.floor(input.createdAfter.getTime() / 1000) } : undefined;

    const [events, subscriptions, sessions, refunds, disputes] = await Promise.all([
      this.stripe.events.list({ limit, ...(created ? { created } : {}) }),
      this.stripe.subscriptions.list({ limit, ...(created ? { created } : {}) }),
      this.stripe.checkout.sessions.list({ limit, ...(created ? { created } : {}) }),
      this.stripe.refunds.list({ limit, ...(created ? { created } : {}) }),
      this.stripe.disputes.list({ limit, ...(created ? { created } : {}) })
    ]);

    return [
      ...events.data.map((event) => ({
        resourceType: 'provider_event' as const,
        providerResourceId: event.id,
        status: event.type,
        localRecordExpectation: StripeEventPolicy.localRecordExpectation(event.type),
        metadata: { type: event.type, created: event.created, object_metadata: stripeObjectMetadata(event) }
      })),
      ...subscriptions.data.map((subscription) => ({
        resourceType: 'subscription' as const,
        providerResourceId: subscription.id,
        status: subscription.status,
        metadata: { metadata: subscription.metadata }
      })),
      ...sessions.data.map((session) => ({
        resourceType: 'checkout_session' as const,
        providerResourceId: session.id,
        status: session.status,
        metadata: { mode: session.mode, payment_status: session.payment_status, metadata: session.metadata }
      })),
      ...refunds.data.map((refund) => ({
        resourceType: 'refund' as const,
        providerResourceId: refund.id,
        status: refund.status ?? null,
        metadata: { payment_intent: refund.payment_intent, charge: refund.charge }
      })),
      ...disputes.data.map((dispute) => ({
        resourceType: 'dispute' as const,
        providerResourceId: dispute.id,
        status: dispute.status,
        metadata: { charge: dispute.charge }
      }))
    ];
  }

  async findPaymentIntentIdForCharge(chargeId: string): Promise<string | null> {
    const charge = await this.stripe.charges.retrieve(chargeId);

    return typeof charge.payment_intent === 'string' ? charge.payment_intent : (charge.payment_intent?.id ?? null);
  }

  async verifiedSubscriptionEnvironment(input: {
    providerSubscriptionId: string; billingAccountId: number; productCode: string;
  }): Promise<string | null> {
    const subscription = await this.stripe.subscriptions.retrieve(input.providerSubscriptionId);
    if (subscription.id !== input.providerSubscriptionId || typeof subscription.livemode !== 'boolean'
      || subscription.metadata?.billing_account_id !== String(input.billingAccountId)
      || subscription.metadata?.product_code !== input.productCode) return null;
    return subscription.livemode ? 'production' : 'test';
  }

  async cancelSubscription(input: {
    providerSubscriptionId: string;
    mode: 'period_end' | 'immediate';
    idempotencyKey?: string | undefined;
  }) {
    const existing = input.mode === 'immediate'
      ? await this.stripe.subscriptions.retrieve(input.providerSubscriptionId) : null;
    const subscription = existing?.status === 'canceled' ? existing :
      input.mode === 'immediate'
        ? await this.stripe.subscriptions.cancel(
          input.providerSubscriptionId,
          {},
          input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined
        )
        : await this.stripe.subscriptions.update(
          input.providerSubscriptionId,
          {
            cancel_at_period_end: true
          },
          input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined
        );

    return {
      provider: this.provider,
      providerSubscriptionId: subscription.id,
      status: subscription.status,
      cancelAtPeriodEnd: subscription.cancel_at_period_end
    };
  }

  async resumeSubscription(input: { providerSubscriptionId: string; idempotencyKey?: string | undefined }) {
    const subscription = await this.stripe.subscriptions.update(
      input.providerSubscriptionId,
      { cancel_at_period_end: false },
      input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined
    );

    return {
      provider: this.provider,
      providerSubscriptionId: subscription.id,
      status: subscription.status,
      approvalUrl: null
    };
  }

  async changeSubscriptionPlan(input: {
    providerSubscriptionId: string;
    providerPriceId: string;
    idempotencyKey?: string | undefined;
  }) {
    const subscription = await this.stripe.subscriptions.retrieve(input.providerSubscriptionId);
    const item = subscription.items.data[0];

    if (!item)
      badRequest('Stripe subscription does not have a subscription item to change.');

    const updated = await this.stripe.subscriptions.update(
      input.providerSubscriptionId,
      {
        items: [{ id: item.id, price: input.providerPriceId }],
        proration_behavior: 'create_prorations'
      },
      input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined
    );

    return {
      provider: this.provider,
      providerSubscriptionId: updated.id,
      status: updated.status,
      approvalUrl: null
    };
  }

  async createRefund(input: {
    providerPaymentIntentId?: string | null | undefined;
    providerChargeId?: string | null | undefined;
    amount?: number | null | undefined;
    reason?: string | null | undefined;
    idempotencyKey?: string | undefined;
    metadata?: Record<string, string> | undefined;
  }) {
    const params: Stripe.RefundCreateParams = {
      ...(input.providerPaymentIntentId
        ? { payment_intent: input.providerPaymentIntentId }
        : input.providerChargeId ? { charge: input.providerChargeId } : {}),
      ...(input.amount ? { amount: input.amount } : {}),
      ...(input.reason === 'duplicate' || input.reason === 'fraudulent' || input.reason === 'requested_by_customer'
        ? { reason: input.reason }
        : {}),
      ...(input.metadata ? { metadata: input.metadata } : {})
    };

    const refund = await this.stripe.refunds.create(
      params,
      input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined
    );

    return {
      provider: this.provider,
      providerRefundId: refund.id,
      status: refund.status ?? null,
      amount: refund.amount,
      currency: refund.currency ?? null
    };
  }
}

function searchValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
}
