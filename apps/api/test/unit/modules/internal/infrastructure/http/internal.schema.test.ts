import { expect } from 'chai';
import {
  checkoutRequestSchema,
  finalizeCheckoutRequestSchema,
  portalRequestSchema
} from '../../../../../../src/modules/internal/infrastructure/http/internal.schema.js';

describe('internal schemas', () => {
  it('accepts Google Play as a native checkout and management provider', () => {
    const checkout = checkoutRequestSchema.safeParse({
      accountId: 'account-1',
      accountType: 'user',
      planCode: 'personal_monthly',
      provider: 'google_play',
      successUrl: 'https://app.example.test/success',
      cancelUrl: 'https://app.example.test/cancel'
    });
    const portal = portalRequestSchema.safeParse({
      accountId: 'account-1',
      accountType: 'user',
      provider: 'google_play',
      returnUrl: 'https://app.example.test/account'
    });

    expect(checkout.success).to.equal(true);
    expect(portal.success).to.equal(true);
  });

  it('does not accept Google Play through hosted checkout finalization', () => {
    const result = finalizeCheckoutRequestSchema.safeParse({
      provider: 'google_play',
      providerSessionId: 'purchase-token-must-not-use-this-route'
    });

    expect(result.success).to.equal(false);
  });
});
