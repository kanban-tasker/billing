import { expect } from 'chai';
import sinon from 'sinon';
import type { BillingStatusDto } from '@billing/types';
import { EffectiveAccessService } from '../../../../../src/modules/review-access/application/EffectiveAccessService.js';

describe('EffectiveAccessService', () => {
  beforeEach(() => { sinon.useFakeTimers({ now: new Date('2026-08-15T00:00:00Z'), toFake:['Date'] }); });
  afterEach(() => { sinon.restore(); });
  const freeStatus: BillingStatusDto = {
    productCode: 'example_notes',
    accountId: 'profile-42',
    accountType: 'user',
    planCode: 'free',
    subscriptionStatus: 'none',
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    provider: null,
    accessSource: 'free',
    accessGrantType: null,
    accessExpiresAt: null,
    managementMode: 'disabled'
  };

  it('reports an active provider subscription as authoritative without loading complimentary grants', async () => {
    const reviewAccess = { listUnexpiredPlanAccessGrants: sinon.stub() };
    const accounts = { findRow: sinon.stub() };
    const plans = { list: sinon.stub() };
    const service = new EffectiveAccessService(reviewAccess as never, accounts as never, plans as never);

    const result = await service.resolve({
      ...freeStatus,
      planCode: 'personal',
      subscriptionStatus: 'active',
      provider: 'stripe',
      currentPeriodEnd: '2026-09-01T00:00:00.000Z'
    });

    expect(result.accessSource).to.equal('provider_subscription');
    expect(result.managementMode).to.equal('stripe');
    expect(result.accessGrantType).to.equal(null);
    expect(accounts.findRow.called).to.equal(false);
    expect(reviewAccess.listUnexpiredPlanAccessGrants.called).to.equal(false);
  });

  it('selects complimentary access by explicit catalog precedence and hides provider management', async () => {
    const lowerExpiry = '2026-10-01T00:00:00.000Z';
    const higherExpiry = '2026-09-01T00:00:00.000Z';
    const reviewAccess = {
      listUnexpiredPlanAccessGrants: sinon.stub().resolves([
        {
          id: 1,
          billingAccountId: 42,
          productCode: 'example_notes',
          planCode: 'starter',
          grantType: 'promotion',
          storeContext: null,
          status: 'active',
          startsAt: '2026-08-01T00:00:00.000Z',
          expiresAt: lowerExpiry,
          reasonCode: 'promotion',
          safeNote: null,
          idempotencyKey: 'grant-starter',
          version: 1,
          createdBySubject: 'operator',
          revokedAt: null,
          revokedBySubject: null,
          revocationReasonCode: null,
          createdAt: '2026-08-01T00:00:00.000Z',
          updatedAt: '2026-08-01T00:00:00.000Z'
        },
        {
          id: 2,
          billingAccountId: 42,
          productCode: 'example_notes',
          planCode: 'personal',
          grantType: 'store_review',
          storeContext: 'microsoft_store',
          status: 'active',
          startsAt: '2026-08-01T00:00:00.000Z',
          expiresAt: higherExpiry,
          reasonCode: 'store_review',
          safeNote: null,
          idempotencyKey: 'grant-review',
          version: 1,
          createdBySubject: 'operator',
          revokedAt: null,
          revokedBySubject: null,
          revocationReasonCode: null,
          createdAt: '2026-08-01T00:00:00.000Z',
          updatedAt: '2026-08-01T00:00:00.000Z'
        }
      ])
    };
    const accounts = { findRow: sinon.stub().resolves({ id: 42 }) };
    const plans = {
      list: sinon.stub().resolves([
        { planCode: 'starter', sortOrder: 10 },
        { planCode: 'personal', sortOrder: 20 }
      ])
    };
    const service = new EffectiveAccessService(reviewAccess as never, accounts as never, plans as never);

    const result = await service.resolve(freeStatus);

    expect(result.planCode).to.equal('personal');
    expect(result.accessSource).to.equal('complimentary');
    expect(result.accessGrantType).to.equal('store_review');
    expect(result.accessExpiresAt).to.deep.equal(higherExpiry);
    expect(result.currentPeriodStart).to.equal('2026-08-01T00:00:00.000Z');
    expect(result.currentPeriodEnd).to.equal(higherExpiry);
    const scheduled = await reviewAccess.listUnexpiredPlanAccessGrants();
    const personal = scheduled[1]!;
    reviewAccess.listUnexpiredPlanAccessGrants.resolves([...scheduled,
      {...personal, startsAt:'2026-09-02T00:00:00.000Z', expiresAt:'2026-09-05T00:00:00.000Z'},
      {...personal, startsAt:higherExpiry, expiresAt:'2026-09-03T00:00:00.000Z'},
      {...personal, startsAt:'2026-09-05T00:00:00.001Z', expiresAt:'2026-10-01T00:00:00.000Z'}]);
    const continuous = await service.resolve(freeStatus);
    expect(continuous.currentPeriodEnd).to.equal(higherExpiry);
    expect(continuous.accessExpiresAt).to.equal('2026-09-05T00:00:00.000Z');
    expect(result.provider).to.equal(null);
    expect(result.managementMode).to.equal('complimentary');
  });
});
