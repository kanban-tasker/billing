import type Stripe from 'stripe';

export interface StripeSubscriptionLifecycle {
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
}

export function stripeSubscriptionLifecycle(subscription: Stripe.Subscription): StripeSubscriptionLifecycle {
  const stripeSubscription = subscription as unknown as {
    cancel_at?: number | null;
    current_period_start?: number | null;
    current_period_end?: number | null;
    items?: {
      data?: Array<{
        current_period_start?: number | null;
        current_period_end?: number | null;
      }>;
    };
  };

  const firstItem = stripeSubscription.items?.data?.[0];
  const cancelAt = stripeSubscription.cancel_at ?? null;
  const isActiveUntilFutureCancel = (subscription.status === 'active' || subscription.status === 'trialing') && cancelAt !== null;

  return {
    currentPeriodStart: unix(stripeSubscription.current_period_start ?? firstItem?.current_period_start),
    currentPeriodEnd: unix(stripeSubscription.current_period_end ?? firstItem?.current_period_end ?? cancelAt),
    cancelAtPeriodEnd: subscription.cancel_at_period_end === true || isActiveUntilFutureCancel
  };
}

function unix(value: number | null | undefined): Date | null {
  return value ? new Date(value * 1000) : null;
}
