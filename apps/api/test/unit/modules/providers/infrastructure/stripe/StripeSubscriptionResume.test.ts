import { expect } from 'chai';
import type Stripe from 'stripe';
import { stripeSubscriptionLifecycle } from '../../../../../../src/modules/providers/infrastructure/stripe/StripeSubscriptionLifecycle.js';

describe('stripeSubscriptionLifecycle resume handling', () => {
  it('maps an active subscription with no cancel_at values as renewing', () => {
    const lifecycle = stripeSubscriptionLifecycle({
      status: 'active',
      cancel_at_period_end: false,
      cancel_at: null,
      current_period_start: 1780979782,
      current_period_end: 1783571782
    } as unknown as Stripe.Subscription);

    expect(lifecycle.cancelAtPeriodEnd).to.equal(false);
    expect(lifecycle.currentPeriodStart?.toISOString()).to.equal('2026-06-09T04:36:22.000Z');
    expect(lifecycle.currentPeriodEnd?.toISOString()).to.equal('2026-07-09T04:36:22.000Z');
  });
});
