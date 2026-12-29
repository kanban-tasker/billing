import { expect } from 'chai';
import { resolveEntitlements } from '@billing/core';
import type { EntitlementDto } from '@billing/types';

function entitlement(featureKey: string, value: boolean | number | string | unknown): EntitlementDto {
  const valueType = typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : typeof value === 'string' ? 'string' : 'json';
  return {
    id: Math.floor(Math.random() * 100000),
    productCode: 'example_notes',
    planCode: 'test',
    featureKey,
    value: { type: valueType as any, value },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

describe('resolveEntitlements', () => {
  it('merges one-time purchase grants with active subscription entitlements', () => {
    const resolved = resolveEntitlements({
      productCode: 'example_notes',
      accountId: 'user-1',
      accountType: 'user',
      planCode: 'pro_monthly',
      subscriptionStatus: 'active',
      entitlements: [
        entitlement('workspace_access', true),
        entitlement('ai_assistant', true),
        entitlement('max_boards', 100),
        entitlement('support_tier', 'pro')
      ],
      grantedEntitlements: [
        entitlement('premium_themes', true),
        entitlement('max_boards', 250),
        entitlement('support_tier', 'grant')
      ]
    });

    expect(resolved.features).to.deep.include({
      workspace_access: true,
      ai_assistant: true,
      premium_themes: true,
      max_boards: 250,
      support_tier: 'grant'
    });
  });

  it('keeps purchase grants when there is no active subscription', () => {
    const resolved = resolveEntitlements({
      productCode: 'example_notes',
      accountId: 'user-1',
      accountType: 'user',
      planCode: null,
      subscriptionStatus: 'none',
      entitlements: [],
      grantedEntitlements: [entitlement('premium_themes', true)]
    });

    expect(resolved.features.premium_themes).to.equal(true);
  });
});
