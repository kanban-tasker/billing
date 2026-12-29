import { expect } from 'chai';
import type Stripe from 'stripe';
import { stripeSubscriptionLifecycle } from '../../../../../../src/modules/providers/infrastructure/stripe/StripeSubscriptionLifecycle.js';

describe('stripeSubscriptionLifecycle', () => {
  it('treats active subscriptions with cancel_at as scheduled cancellation', () => {
    const lifecycle = stripeSubscriptionLifecycle({
      status: 'active',
      cancel_at_period_end: false,
      cancel_at: 1783571782,
      current_period_start: 1780979782,
      current_period_end: 1783571782
    } as unknown as Stripe.Subscription);

    expect(lifecycle.cancelAtPeriodEnd).to.equal(true);
    expect(lifecycle.currentPeriodStart?.toISOString()).to.equal('2026-06-09T04:36:22.000Z');
    expect(lifecycle.currentPeriodEnd?.toISOString()).to.equal('2026-07-09T04:36:22.000Z');
  });

  it('uses subscription item period fields when Stripe omits top-level period fields', () => {
    const lifecycle = stripeSubscriptionLifecycle({
      status: 'active',
      cancel_at_period_end: true,
      cancel_at: null,
      items: {
        data: [{
          current_period_start: 1777593600,
          current_period_end: 1780272000
        }]
      }
    } as unknown as Stripe.Subscription);

    expect(lifecycle.cancelAtPeriodEnd).to.equal(true);
    expect(lifecycle.currentPeriodStart?.toISOString()).to.equal('2026-05-01T00:00:00.000Z');
    expect(lifecycle.currentPeriodEnd?.toISOString()).to.equal('2026-06-01T00:00:00.000Z');
  });

  it('does not treat already canceled subscriptions as active scheduled cancellation', () => {
    const lifecycle = stripeSubscriptionLifecycle({
      status: 'canceled',
      cancel_at_period_end: false,
      cancel_at: 1783571782
    } as unknown as Stripe.Subscription);

    expect(lifecycle.cancelAtPeriodEnd).to.equal(false);
    expect(lifecycle.currentPeriodEnd?.toISOString()).to.equal('2026-07-09T04:36:22.000Z');
  });
});
