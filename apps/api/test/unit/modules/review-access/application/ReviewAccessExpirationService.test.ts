import { expect } from 'chai';
import sinon from 'sinon';
import { ReviewAccessExpirationService } from '../../../../../src/modules/review-access/application/ReviewAccessExpirationService.js';

describe('ReviewAccessExpirationService', () => {
  it('revokes grant credits and publishes a durable access-change event once', async () => {
    const grant = {
      id: 17,
      billingAccountId: 42,
      productCode: 'example_notes',
      planCode: 'personal',
      grantType: 'store_review',
      expiresAt: '2026-08-03T12:00:00.000Z',
      version: 2
    };
    const reviewAccess = { expireDuePlanAccessGrants: sinon.stub().resolves([grant]) };
    const accounts = { findById: sinon.stub().resolves({ external_account_id: '9001' }) };
    const productEvents = { publish: sinon.stub().resolves() };
    const usage = { revokePlanAccessCredits: sinon.stub().resolves() };
    const logger = { info: sinon.stub() };
    const service = new ReviewAccessExpirationService(
      reviewAccess as never,
      accounts as never,
      productEvents as never,
      usage as never,
      logger as never
    );

    const count = await service.processDue(new Date('2026-08-03T12:01:00.000Z'));

    expect(count).to.equal(1);
    expect(usage.revokePlanAccessCredits.calledWithMatch({ grantId: 17, reason: 'grant_expired' })).to.equal(true);
    expect(
      productEvents.publish.calledWithMatch({
        eventType: 'plan_access.changed',
        idempotencyKey: 'plan_access.expired:17:2',
        payload: { accountId: '9001', outcome: 'expired' }
      })
    ).to.equal(true);
  });

  it('executes each durable scheduled occurrence without a process-local cooldown', async () => {
    const reviewAccess = { expireDuePlanAccessGrants: sinon.stub().resolves([]) };
    const service = new ReviewAccessExpirationService(
      reviewAccess as never,
      {} as never,
      {} as never,
      {} as never,
      { info: sinon.stub() } as never
    );

    await service.processDue(new Date('2026-08-03T12:00:00.000Z'));
    await service.processDue(new Date('2026-08-03T12:01:00.000Z'));

    expect(reviewAccess.expireDuePlanAccessGrants.calledTwice).to.equal(true);
  });
});
