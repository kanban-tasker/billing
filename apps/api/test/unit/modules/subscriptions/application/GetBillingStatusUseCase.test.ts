import { expect } from 'chai';
import sinon from 'sinon';
import { GetBillingStatusUseCase } from '../../../../../src/modules/subscriptions/application/GetBillingStatusUseCase.js';

describe('GetBillingStatusUseCase', () => {
  const effectiveAccess = {
    resolve: sinon.stub().callsFake(async (status: any) => ({
      ...status,
      accessSource: status.subscriptionStatus === 'active' ? 'provider_subscription' : 'free',
      accessGrantType: null,
      accessExpiresAt: null,
      managementMode: status.provider === 'apple' ? 'app_store' : 'disabled'
    }))
  };

  it('treats an active subscription with an expired period end as canceled', async () => {
    const subscriptions = {
      findStatusForAccount: sinon.stub().resolves({
        product_code: 'example_notes',
        external_account_type: 'user',
        plan_code: 'pro_monthly',
        status: 'active',
        provider: 'apple',
        current_period_start: '2026-06-09T04:36:22.000Z',
        current_period_end: Date.now() - 60_000,
        cancel_at_period_end: false,
        metadata_json: '{}'
      })
    };
    const useCase = new GetBillingStatusUseCase(subscriptions as any, effectiveAccess as any);

    const result = await useCase.execute('example_notes', 'user-1');

    expect(result).to.include({
      productCode: 'example_notes',
      accountId: 'user-1',
      accountType: 'user',
      planCode: 'pro_monthly',
      subscriptionStatus: 'canceled',
      currentPeriodStart: '2026-06-09T04:36:22.000Z',
      cancelAtPeriodEnd: false,
      provider: 'apple'
    });
  });

  it('preserves UTC for SQL timestamps and converts legacy epoch seconds before returning the period end', async () => {
    const cutoff = Math.floor(Date.now() / 1000) - 60;
    const expected = new Date(cutoff * 1000).toISOString();
    for (const end of [cutoff, String(cutoff), expected.slice(0, 19).replace('T', ' ')]) {
      const subscriptions = {
        findStatusForAccount: sinon.stub().resolves({
          product_code: 'example_notes', external_account_type: 'user', plan_code: 'plus',
          status: 'trialing', current_period_end: end, cancel_at_period_end: true
        })
      };
      const useCase = new GetBillingStatusUseCase(subscriptions as any, effectiveAccess as any);
      expect(await useCase.execute('example_notes', 'user-1')).include({
        subscriptionStatus: 'canceled', currentPeriodEnd: expected, cancelAtPeriodEnd: false
      });
    }
  });

  it('keeps active subscriptions active when their period end is in the future', async () => {
    const subscriptions = {
      findStatusForAccount: sinon.stub().resolves({
        product_code: 'example_notes',
        external_account_type: 'user',
        plan_code: 'pro_monthly',
        status: 'active',
        provider: 'apple',
        current_period_start: '2026-06-09T04:36:22.000Z',
        current_period_end: Date.now() + 60_000,
        cancel_at_period_end: false,
        metadata_json: '{}'
      })
    };
    const useCase = new GetBillingStatusUseCase(subscriptions as any, effectiveAccess as any);

    const result = await useCase.execute('example_notes', 'user-1');

    expect(result.subscriptionStatus).to.equal('active');
    expect(result.currentPeriodStart).to.equal('2026-06-09T04:36:22.000Z');
  });
});
