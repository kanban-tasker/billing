import type { BillingActivityType, UsageGrantType } from '@billing/types';

// The grant ledger owns these events. A revocation or an unrelated entitlement
// must not be suppressed just because it mentions a grant.
const grantKinds = {
  monthly_subscription: true, purchased_topup: true, admin_grant: true, promo: true
} satisfies Record<UsageGrantType, true>;
export const grantEvents = Object.keys(grantKinds).map(kind => 'credit_grant.' + kind);

export function isGrantEntry(category: string, event: string, resource: unknown, id: unknown): boolean {
  return category === 'entitlement' && resource === 'credit_grant' &&
    /^[1-9][0-9]*$/.test(String(id)) && grantEvents.includes(event);
}

export function categoryToActivityType(category: string): BillingActivityType {
  switch (category) {
    case 'refund':
    case 'dispute':
    case 'subscription':
    case 'checkout':
    case 'reconciliation':
    case 'webhook':
    case 'apple_transaction':
      return category;
    default:
      return 'payment';
  }
}
