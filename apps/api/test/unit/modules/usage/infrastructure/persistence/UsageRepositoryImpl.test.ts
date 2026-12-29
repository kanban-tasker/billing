import { expect } from 'chai';
import sinon from 'sinon';
import { UsageRepositoryImpl } from '../../../../../../src/modules/usage/infrastructure/persistence/UsageRepositoryImpl.js';
import { UsageSummaryTransitionError } from '../../../../../../src/modules/usage/domain/UsageSummaryTransitionError.js';

describe('UsageRepositoryImpl', () => {
  it('separates the current included period from rolled-over included credits', async () => {
    const currentStart = new Date('2026-06-01T00:00:00.000Z');
    const currentEnd = new Date('2026-07-01T00:00:00.000Z');
    const row = (overrides: Record<string, unknown>) => ({
      id: 1,
      grant_id: 'grant_1',
      product_code: 'example_notes',
      billing_account_id: 1,
      external_account_id: 'test-account',
      meter_code: 'ai_credits',
      grant_type: 'monthly_subscription',
      source_provider: 'stripe',
      source_type: 'subscription',
      source_id: 'stripe:default:sub_1:period',
      original_amount: 250,
      remaining_amount: 250,
      period_start: currentStart,
      period_end: currentEnd,
      expires_at: null,
      status: 'active',
      metadata_json: '{}',
      created_at: currentStart,
      updated_at: currentStart,
      ...overrides
    });
    const dao = {
      summary: sinon.stub().resolves({
        grants: [
          row({ id: 1, grant_id: 'old', source_id: 'stripe:default:sub_1:old', remaining_amount: 100, period_start: new Date('2026-05-01T00:00:00.000Z'), period_end: currentStart }),
          row({ id: 2, grant_id: 'current' })
        ],
        events: [],
        daily: [],
        activeSubscription: {
          provider: 'stripe', provider_environment: 'default', provider_subscription_id: 'sub_1',
          current_period_start: currentStart, current_period_end: currentEnd
        },
        balance: { granted: 500, used: 150, reserved: 0, remaining: 350, periodStart: currentStart, periodEnd: currentEnd }
      })
    };
    const repository = new UsageRepositoryImpl(dao as never);

    const summary = await repository.summary('example_notes', 'test-account', 'ai_credits');

    expect(summary.breakdown?.monthlyIncluded).to.deep.include({ originalAmount: 500, remainingAmount: 350, grantCount: 2 });
    expect(summary.breakdown?.currentPeriodIncluded).to.deep.include({ originalAmount: 250, remainingAmount: 250, grantCount: 1 });
    expect(summary.breakdown?.rolledOverIncluded).to.deep.include({ originalAmount: 250, remainingAmount: 100, grantCount: 1 });
  });

  it('uses the explicit Google Play period key when renewal keeps the original purchase start', async () => {
    const originalStart = new Date('2026-08-11T19:53:30.873Z');
    const renewedEnd = new Date('2026-08-11T20:03:30.509Z');
    const row = (overrides: Record<string, unknown>) => ({
      id: 1,
      grant_id: 'grant_1',
      product_code: 'example_notes',
      billing_account_id: 1,
      external_account_id: 'test-account',
      meter_code: 'ai_credits',
      grant_type: 'monthly_subscription',
      source_provider: 'google_play',
      source_type: 'subscription',
      source_id: 'google_play:test:subscription-hash:period',
      original_amount: 250,
      remaining_amount: 250,
      period_start: originalStart,
      period_end: renewedEnd,
      expires_at: null,
      status: 'active',
      metadata_json: JSON.stringify({
        providerEnvironment: 'test',
        providerSubscriptionId: 'subscription-hash',
        periodKey: 'current-order-hash'
      }),
      created_at: originalStart,
      updated_at: originalStart,
      ...overrides
    });
    const dao = {
      summary: sinon.stub().resolves({
        grants: [
          row({
            id: 1,
            grant_id: 'prior-period',
            source_id: 'google_play:test:subscription-hash:prior-order-hash',
            metadata_json: JSON.stringify({
              providerEnvironment: 'test',
              providerSubscriptionId: 'subscription-hash',
              periodKey: 'prior-order-hash'
            })
          }),
          row({ id: 2, grant_id: 'current-period' })
        ],
        events: [],
        daily: [],
        activeSubscription: {
          provider: 'google_play',
          provider_environment: 'test',
          provider_subscription_id: 'subscription-hash',
          current_period_start: originalStart,
          current_period_end: renewedEnd,
          metadata_json: JSON.stringify({ currentPeriodKey: 'current-order-hash' })
        },
        balance: {
          granted: 500,
          used: 0,
          reserved: 0,
          remaining: 500,
          periodStart: originalStart,
          periodEnd: renewedEnd
        }
      })
    };
    const repository = new UsageRepositoryImpl(dao as never);

    const summary = await repository.summary('example_notes', 'test-account', 'ai_credits');

    expect(summary.breakdown?.currentPeriodIncluded).to.deep.include({
      originalAmount: 250,
      remainingAmount: 250,
      grantCount: 1
    });
    expect(summary.breakdown?.rolledOverIncluded).to.deep.include({
      originalAmount: 250,
      remainingAmount: 250,
      grantCount: 1
    });
  });

  it('retries a transiently incoherent balance and grant snapshot', async () => {
    const dao = {
      summary: sinon.stub()
        .onFirstCall().resolves(summaryResult(500, 0))
        .onSecondCall().resolves(summaryResult(500, 500))
    };
    const repository = new UsageRepositoryImpl(dao as never);

    const summary = await repository.summary('example_notes', 'test-account', 'ai_credits');

    expect(dao.summary.callCount).to.equal(2);
    expect(summary.remaining).to.equal(500);
    expect(summary.breakdown?.purchasedTopUp.remainingAmount).to.equal(500);
  });

  it('fails closed after repeated incoherent snapshots', async () => {
    const dao = { summary: sinon.stub().resolves(summaryResult(500, 0)) };
    const repository = new UsageRepositoryImpl(dao as never);

    let error: unknown;
    try {
      await repository.summary('example_notes', 'test-account', 'ai_credits');
    } catch (caught) {
      error = caught;
    }

    expect(dao.summary.callCount).to.equal(3);
    expect(error).to.be.instanceOf(UsageSummaryTransitionError);
    expect((error as Error).message).to.equal('Billing usage summary could not be read as a coherent snapshot.');
  });
});

function summaryResult(grantRemaining: number, balanceRemaining: number) {
  const now = new Date('2026-08-13T00:00:00.000Z');
  return {
    grants: [{
      id: 1,
      grant_id: 'purchase-grant',
      product_code: 'example_notes',
      billing_account_id: 1,
      external_account_id: 'test-account',
      meter_code: 'ai_credits',
      grant_type: 'purchased_topup',
      source_provider: 'google_play',
      source_type: 'purchase',
      source_id: 'safe-test-source',
      original_amount: 500,
      remaining_amount: grantRemaining,
      period_start: null,
      period_end: null,
      expires_at: null,
      status: 'active',
      metadata_json: '{}',
      created_at: now,
      updated_at: now
    }],
    events: [],
    daily: [],
    activeSubscription: undefined,
    balance: {
      granted: 500,
      used: 0,
      reserved: 0,
      remaining: balanceRemaining,
      periodStart: null,
      periodEnd: null
    }
  };
}
