import { eventProcessorFixture } from '../../../helpers/provider-event-processor.js';
import { expect } from 'chai';
import sinon from 'sinon';
import { GooglePlayPublisherError } from '../../../../../src/modules/google-play/domain/GooglePlayPublisher.js';
import { GooglePlayReconciliationService } from '../../../../../src/modules/google-play/application/GooglePlayReconciliationService.js';
import { HttpError } from '../../../../../src/http/errors.js';
import { sanitizeLogMetadata } from '../../../../../src/telemetry/SafeTelemetry.js';

describe('GooglePlayReconciliationService', () => {
  describe('sweepVoidedPurchases', () => {
    it('uses the full window on bootstrap or a long outage and the configured overlap otherwise', async () => {
      const now = Date.UTC(2026, 10, 16);
      const clock = sinon.useFakeTimers({ now, toFake: ['Date'] });
      try {
        const packageName = config().packageName;
        const day = 24 * 60 * 60_000;
        const lastVoidSweep = sinon.stub();
        const advanceVoidSweep = sinon.stub().resolves();
        const listVoidedPurchases = sinon.stub().resolves([]);
        const logger = { warn: sinon.stub() };
        const worker = new GooglePlayReconciliationService(
          {} as never, { lastVoidSweep, advanceVoidSweep } as never, {} as never, { listVoidedPurchases } as never,
          {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
          logger as never, config(), eventProcessorFixture({})
        );
        for (const previous of [null, now - 31 * day, now - day / 4]) {
          lastVoidSweep.resolves(previous);
          await worker.sweepVoidedPurchases();
        }
        expect(listVoidedPurchases.args.map(([request]) => request)).to.deep.equal([
          { packageName }, { packageName }, { packageName, startTime: new Date(now - 3 * day) }
        ]);
        sinon.assert.calledOnce(logger.warn);
        sinon.assert.alwaysCalledWithExactly(advanceVoidSweep, packageName, now);
      } finally {
        clock.restore();
      }
    });
  });

  describe('reconcileDue', () => {
    it('continues sibling records after a diagnostic sink throws without replaying work', async () => {
      const first = tokenRecord();
      const second = tokenRecord({ id: 2, purchaseTokenHash: 'd'.repeat(64) });
      const purchaseService = { reconcileToken: sinon.stub() };
      purchaseService.reconcileToken.onFirstCall().rejects(new GooglePlayPublisherError('private', 'purchase_not_found', false));
      purchaseService.reconcileToken.onSecondCall().resolves(true);
      const tokens = {
        listForReconciliation: sinon.stub().resolves([first, second]),
        findByHash: sinon.stub().resolves(first),
        scheduleReconciliationRetry: sinon.stub().resolves()
      };
      const service = reconciliationService(purchaseService, tokens, { warn: sinon.stub().throws(new Error('sink')) });
      let failure: unknown;
      try { await service.reconcileDue(); } catch (error) { failure = error; }
      expect((failure as Error).message).to.contain('failed for 1 of 2');
      sinon.assert.calledTwice(purchaseService.reconcileToken);
      sinon.assert.calledOnce(tokens.scheduleReconciliationRetry);
    });

    it('passes the sixty-day query cutoff and exports safe persisted failure correlation', async () => {
      const clock = sinon.useFakeTimers({ now: new Date('2026-10-28T21:00:00Z'), toFake: ['Date'] });
      try {
        const record = tokenRecord({ id: 2, reconciliationAttempts: 32 });
        const tokens = { listForReconciliation: sinon.stub().resolves([record]),
          findByHash: sinon.stub().resolves(record), scheduleReconciliationRetry: sinon.stub().resolves() };
        const logger = { warn: sinon.stub() };
        const service = reconciliationService({ reconcileToken: sinon.stub().rejects(
          new GooglePlayPublisherError('private provider response', 'purchase_not_found', false, undefined, 410)) }, tokens, logger);
        await service.reconcileDue().catch(() => undefined);
        sinon.assert.calledOnceWithExactly(tokens.listForReconciliation, 100, new Date('2026-08-29T21:00:00Z'));
        expect(sanitizeLogMetadata(logger.warn.firstCall.args[1])).to.deep.equal({
          provider: 'google_play', purchaseRecordId: 2, attemptCount: 33,
          operation: 'google-play-reconcile', stage: 'purchase-reconciliation', outcome: 'failed',
          retryDelayMs: 21600000, statusCode: 410, errorType: 'Error', errorCode: 'purchase_not_found'
        });
        expect(JSON.stringify(logger.warn.firstCall.args)).not.to.contain(record.purchaseTokenHash);
      } finally { clock.restore(); }
    });

    it('backs off temporary failures and leaves them eligible for a later retry', async () => {
      const record = tokenRecord({ reconciliationAttempts: 0, reconciliationStatus: 'eligible' });
      const tokens = {
        listForReconciliation: sinon.stub().resolves([record]),
        findByHash: sinon.stub().resolves(record),
        scheduleReconciliationRetry: sinon.stub().resolves()
      };
      const service = reconciliationService(
        { reconcileToken: sinon.stub().rejects(new GooglePlayPublisherError('busy', 'publisher_503', true)) },
        tokens
      );

      let thrown: unknown;
      try {
        await service.reconcileDue();
      } catch (error) {
        thrown = error;
      }

      expect(String((thrown as Error).message)).to.contain('failed for 1 of 1');
      expect(tokens.scheduleReconciliationRetry.calledOnce).to.equal(true);
      expect(tokens.scheduleReconciliationRetry.firstCall.args[2]).to.equal('publisher_503');
    });

    it('does not reschedule a purchase durably quarantined during reconciliation', async () => {
      const record = tokenRecord({ reconciliationAttempts: 0, reconciliationStatus: 'eligible' });
      const quarantined = tokenRecord({ reconciliationStatus: 'quarantined' });
      const tokens = {
        listForReconciliation: sinon.stub().resolves([record]),
        findByHash: sinon.stub().resolves(quarantined),
        scheduleReconciliationRetry: sinon.stub().resolves()
      };
      const service = reconciliationService(
        { reconcileToken: sinon.stub().rejects(new Error('durably quarantined')) },
        tokens
      );

      const result = await service.reconcileDue();

      expect(result).to.deep.equal({ checked: 1, failed: 0 });
      expect(tokens.scheduleReconciliationRetry.notCalled).to.equal(true);
    });
  });

  describe('processRtdn', () => {
    it('marks an RTDN event processed when its authoritative reconciliation wins the token lock', async () => {
      const purchaseTokenHash = 'b'.repeat(64);
      const events = {
        findById: sinon.stub().resolves({
          provider: 'google_play',
          event_type: 'subscription_notification',
          payload_json: JSON.stringify({ purchaseTokenHash })
        }),
        markProcessing: sinon.stub().resolves(),
        markProcessed: sinon.stub().resolves(),
        markFailed: sinon.stub().resolves(),
        recordAttempt: sinon.stub().resolves()
      };
      const service = new GooglePlayReconciliationService(
        { reconcileToken: sinon.stub().resolves(true) } as any,
        {} as any,
        {} as any,
        {} as any,
        events as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        config(),
        eventProcessorFixture(events)
      );

      await service.processRtdn(13);

      expect(events.markProcessed.calledOnceWith(13)).to.equal(true);
      expect(events.markFailed.notCalled).to.equal(true);
      expect(events.recordAttempt.calledOnce).to.equal(true);
      expect(
        events.recordAttempt.calledWithMatch({
          providerEventRowId: 13,
          status: 'processed',
          metadata: { linked: true }
        })
      ).to.equal(true);
    });

    it('defers token contention without marking the provider event failed', async () => {
      const purchaseTokenHash = 'a'.repeat(64);
      const events = {
        findById: sinon.stub().resolves({
          provider: 'google_play',
          event_type: 'subscription_notification',
          payload_json: JSON.stringify({ purchaseTokenHash })
        }),
        markProcessing: sinon.stub().resolves(),
        markDeferred: sinon.stub().resolves(),
        markProcessed: sinon.stub().resolves(),
        markFailed: sinon.stub().resolves(),
        recordAttempt: sinon.stub().resolves()
      };
      const service = new GooglePlayReconciliationService(
        {
          reconcileToken: sinon
            .stub()
            .rejects(
              new HttpError(503, 'Service Unavailable', 'Purchase is being processed.', 'google_play_operation_busy')
            )
        } as any,
        {} as any,
        {} as any,
        {} as any,
        events as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        config(),
        eventProcessorFixture(events)
      );

      let thrown: unknown;
      try {
        await service.processRtdn(12);
      } catch (error) {
        thrown = error;
      }

      expect((thrown as HttpError).code).to.equal('google_play_operation_busy');
      expect(events.markDeferred.calledOnceWith(12)).to.equal(true);
      expect(events.markFailed.notCalled).to.equal(true);
      expect(events.recordAttempt.calledOnce).to.equal(true);
      expect(
        events.recordAttempt.calledWithMatch({
          providerEventRowId: 12,
          status: 'deferred',
          errorMessage: 'google_play_operation_busy',
          metadata: { outcome: 'token-contention' }
        })
      ).to.equal(true);
    });

    it('does not mark a void complete until entitlement and credit revocation succeeds', async () => {
      const purchaseTokenHash = 'c'.repeat(64);
      const record = tokenRecord({ purchaseTokenHash });
      const tokens = {
        findByHash: sinon.stub().resolves(record),
        readPurchaseToken: sinon.stub().resolves('encrypted-token-plaintext'),
        runWithOperationLock: async (_hash: string, operation: () => Promise<unknown>) => operation(),
        tryAcquireOperationLock: sinon.stub().resolves(true),
        releaseOperationLock: sinon.stub().resolves(),
        markVoided: sinon.stub().resolves()
      };
      const events = {
        findById: sinon.stub().resolves({
          provider: 'google_play',
          event_type: 'voided_purchase_notification',
          payload_json: JSON.stringify({
            purchaseTokenHash,
            orderIdHash: 'd'.repeat(64),
            eventTimeMillis: '2026-08-01T00:00:00.000Z',
            notificationType: '1'
          })
        }),
        markProcessing: sinon.stub().resolves(),
        markProcessed: sinon.stub().resolves(),
        markFailed: sinon.stub().resolves(),
        recordAttempt: sinon.stub().resolves()
      };
      const purchases = {
        findByProviderSession: sinon.stub().resolves({
          id: 41,
          providerPaymentIntentId: 'order-hash',
          amount: 499,
          currency: 'usd'
        }),
        applyLifecycleEvent: sinon.stub().resolves()
      };
      const service = new GooglePlayReconciliationService(
        { reconcileToken: sinon.stub().rejects({ code: 'purchase_not_found' }) } as any,
        tokens as any,
        {} as any,
        { getPurchase: sinon.stub().rejects({ code: 'purchase_not_found' }) } as any,
        events as any,
        {} as any,
        purchases as any,
        { markForPurchase: sinon.stub().resolves() } as any,
        { revokeUnspentPurchaseCredits: sinon.stub().rejects(new Error('credit revoke failed')) } as any,
        { append: sinon.stub().resolves() } as any,
        {} as any,
        { warn: sinon.stub() } as any,
        {
          enabled: true,
          packageName: 'org.example.notes',
          reconciliation: { batchSize: 100, voidedLookbackHours: 72 }
        },
        eventProcessorFixture(events)
      );

      let thrown: unknown;
      try {
        await service.processRtdn(9);
      } catch (error) {
        thrown = error;
      }

      expect(String((thrown as Error).message)).to.equal('credit revoke failed');
      expect(tokens.markVoided.notCalled).to.equal(true);
      expect(events.markProcessed.notCalled).to.equal(true);
      expect(events.markFailed.calledOnce).to.equal(true);
    });

    it('revokes a voided one-time purchase in the environment that created its credit grant', async () => {
      const purchaseTokenHash = '4'.repeat(64);
      const orderIdHash = '5'.repeat(64);
      const record = tokenRecord({ purchaseTokenHash, latestOrderIdHash: orderIdHash, providerEnvironment: 'test' });
      const tokens = {
        findByHash: sinon.stub().resolves(record),
        readPurchaseToken: sinon.stub().resolves('one-time-token'),
        runWithOperationLock: async (_hash: string, operation: () => Promise<unknown>) => operation(),
        tryAcquireOperationLock: sinon.stub().resolves(true),
        releaseOperationLock: sinon.stub().resolves(),
        markVoided: sinon.stub().resolves()
      };
      const events = providerEvent({
        purchaseTokenHash,
        orderIdHash,
        eventTimeMillis: '2026-08-01T00:00:00.000Z'
      });
      const purchases = {
        findByProviderSession: sinon.stub().resolves({
          id: 42,
          providerPaymentIntentId: 'order-hash',
          amount: 499,
          currency: 'usd'
        }),
        applyLifecycleEvent: sinon.stub().resolves()
      };
      const usage = {
        revokeUnspentPurchaseCredits: sinon
          .stub()
          .resolves({ grantId: 'grant-42', revokedAmount: 500, consumedAmount: 0 })
      };
      const service = new GooglePlayReconciliationService(
        {} as any,
        tokens as any,
        {} as any,
        { getPurchase: sinon.stub().rejects({ code: 'purchase_not_found' }) } as any,
        events as any,
        {} as any,
        purchases as any,
        { markForPurchase: sinon.stub().resolves() } as any,
        usage as any,
        { append: sinon.stub().resolves() } as any,
        {} as any,
        { warn: sinon.stub() } as any,
        config(),
        eventProcessorFixture(events)
      );

      await service.processRtdn(14);

      expect(usage.revokeUnspentPurchaseCredits.calledOnce).to.equal(true);
      expect(
        usage.revokeUnspentPurchaseCredits.calledWithMatch({
          provider: 'google_play',
          providerEnvironment: 'test',
          providerObjectId: purchaseTokenHash
        })
      ).to.equal(true);
      expect(tokens.markVoided.calledWith(purchaseTokenHash, orderIdHash)).to.equal(true);
      expect(events.markProcessed.calledOnceWith(14)).to.equal(true);
    });

    it('repairs a previously recorded void whose environment-specific grant remained active', async () => {
      const purchaseTokenHash = '6'.repeat(64);
      const orderIdHash = '7'.repeat(64);
      const record = tokenRecord({
        purchaseTokenHash,
        latestOrderIdHash: orderIdHash,
        providerEnvironment: 'test',
        voidedAt: new Date('2026-08-01T00:00:00.000Z')
      });
      const tokens = {
        findByHash: sinon.stub().resolves(record),
        readPurchaseToken: sinon.stub().resolves('one-time-token'),
        runWithOperationLock: async (_hash: string, operation: () => Promise<unknown>) => operation(),
        tryAcquireOperationLock: sinon.stub().resolves(true),
        releaseOperationLock: sinon.stub().resolves(),
        markVoided: sinon.stub()
      };
      const events = providerEvent({
        purchaseTokenHash,
        orderIdHash,
        eventTimeMillis: '2026-08-01T00:00:00.000Z'
      });
      const usage = {
        revokeUnspentPurchaseCredits: sinon.stub().resolves({
          grantId: 'grant-42',
          revokedAmount: 500,
          consumedAmount: 0,
          alreadyRevoked: false
        })
      };
      const timeline = { append: sinon.stub().resolves() };
      const service = new GooglePlayReconciliationService(
        {} as any,
        tokens as any,
        {} as any,
        { getPurchase: sinon.stub().rejects({ code: 'purchase_not_found' }) } as any,
        events as any,
        {} as any,
        { findByProviderSession: sinon.stub().resolves({ id: 42 }) } as any,
        {} as any,
        usage as any,
        timeline as any,
        {} as any,
        { warn: sinon.stub() } as any,
        config(),
        eventProcessorFixture(events)
      );

      await service.processRtdn(15);

      expect(usage.revokeUnspentPurchaseCredits.calledOnce).to.equal(true);
      expect(
        usage.revokeUnspentPurchaseCredits.calledWithMatch({
          provider: 'google_play',
          providerEnvironment: 'test',
          providerObjectId: purchaseTokenHash
        })
      ).to.equal(true);
      expect(tokens.markVoided.notCalled).to.equal(true);
      expect(timeline.append.notCalled).to.equal(true);
      expect(events.markProcessed.calledOnceWith(15)).to.equal(true);
    });

    it('revokes only the historical order allowance when Publisher reports a newer order', async () => {
      const purchaseTokenHash = 'e'.repeat(64);
      const currentOrderHash = 'f'.repeat(64);
      const record = tokenRecord({
        purchaseTokenHash,
        productType: 'subscription',
        productId: 'personal_monthly',
        latestOrderIdHash: currentOrderHash
      });
      const tokens = {
        findByHash: sinon.stub().resolves(record),
        readPurchaseToken: sinon.stub().resolves('subscription-token'),
        storeToken: sinon.stub().resolves(record),
        updateVerification: sinon.stub().resolves(record),
        runWithOperationLock: async (_hash: string, operation: () => Promise<unknown>) => operation(),
        tryAcquireOperationLock: sinon.stub().resolves(true),
        releaseOperationLock: sinon.stub().resolves(),
        markVoided: sinon.stub()
      };
      const events = providerEvent({
        purchaseTokenHash,
        orderIdHash: '1'.repeat(64),
        eventTimeMillis: '2026-08-01T00:00:00.000Z'
      });
      const subscriptions = {
        findByProvider: sinon.stub(),
        applyLifecycleTransition: sinon.stub()
      };
      const usage = { revokeUnspentSubscriptionCredits: sinon.stub().resolves({ grantId: 'old-grant', alreadyRevoked: false }) };
      const service = new GooglePlayReconciliationService(
        {} as any,
        tokens as any,
        { hash: sinon.stub().withArgs('new-order').returns(currentOrderHash) } as any,
        { getPurchase: sinon.stub().resolves(subscriptionSnapshot('new-order')) } as any,
        events as any,
        subscriptions as any,
        {} as any,
        {} as any,
        usage as any,
        { append: sinon.stub() } as any,
        {} as any,
        { warn: sinon.stub() } as any,
        config(),
        eventProcessorFixture(events)
      );

      await service.processRtdn(10);

      sinon.assert.calledOnceWithMatch(usage.revokeUnspentSubscriptionCredits, {
        providerSubscriptionId: purchaseTokenHash, periodKey: '1'.repeat(64),
        billingAccountId: record.billingAccountId, providerEnvironment: record.providerEnvironment
      });
      expect(tokens.markVoided.notCalled).to.equal(true);
      expect(subscriptions.applyLifecycleTransition.notCalled).to.equal(true);
      expect(events.markProcessed.calledOnce).to.equal(true);
    });

    it('authoritatively cancels the exact subscription order that was voided', async () => {
      const purchaseTokenHash = '2'.repeat(64);
      const orderIdHash = '3'.repeat(64);
      const record = tokenRecord({
        purchaseTokenHash,
        productType: 'subscription',
        productId: 'personal_monthly',
        latestOrderIdHash: orderIdHash
      });
      const tokens = {
        findByHash: sinon.stub().resolves(record),
        readPurchaseToken: sinon.stub().resolves('subscription-token'),
        storeToken: sinon.stub().resolves(record),
        updateVerification: sinon.stub().resolves(record),
        runWithOperationLock: async (_hash: string, operation: () => Promise<unknown>) => operation(),
        tryAcquireOperationLock: sinon.stub().resolves(true),
        releaseOperationLock: sinon.stub().resolves(),
        markVoided: sinon.stub().resolves()
      };
      const events = providerEvent({
        purchaseTokenHash,
        orderIdHash,
        eventTimeMillis: '2026-08-01T00:00:00.000Z'
      });
      const subscriptions = {
        findByProvider: sinon.stub().resolves({ planCode: 'personal' }),
        applyLifecycleTransition: sinon.stub().resolves({})
      };
      const usage = {
        revokeUnspentSubscriptionCredits: sinon.stub().resolves({ grantId: '1', revokedAmount: 250, consumedAmount: 0 })
      };
      const service = new GooglePlayReconciliationService(
        {} as any,
        tokens as any,
        { hash: sinon.stub().withArgs('current-order').returns(orderIdHash) } as any,
        { getPurchase: sinon.stub().resolves(subscriptionSnapshot('current-order')) } as any,
        events as any,
        subscriptions as any,
        {} as any,
        {} as any,
        usage as any,
        { append: sinon.stub().resolves() } as any,
        {} as any,
        { warn: sinon.stub() } as any,
        config(),
        eventProcessorFixture(events)
      );

      await service.processRtdn(11);

      expect(
        subscriptions.applyLifecycleTransition.calledWithMatch({
          subscription: { status: 'canceled', authoritative: true }
        })
      ).to.equal(true);
      expect(
        usage.revokeUnspentSubscriptionCredits.calledWithMatch({
          provider: 'google_play',
          providerEnvironment: 'test',
          providerSubscriptionId: purchaseTokenHash,
          periodKey: orderIdHash
        })
      ).to.equal(true);
      expect(tokens.markVoided.calledWith(purchaseTokenHash, orderIdHash)).to.equal(true);
    });
  });
});

function providerEvent(payload: Record<string, unknown>) {
  return {
    findById: sinon.stub().resolves({
      provider: 'google_play',
      event_type: 'voided_purchase_notification',
      payload_json: JSON.stringify(payload)
    }),
    markProcessing: sinon.stub().resolves(),
    markProcessed: sinon.stub().resolves(),
    markFailed: sinon.stub().resolves(),
    recordAttempt: sinon.stub().resolves()
  };
}

function subscriptionSnapshot(latestOrderId: string) {
  return {
    productId: 'personal_monthly',
    productType: 'subscription' as const,
    purchaseState: 'active' as const,
    rawProviderStatus: 'SUBSCRIPTION_STATE_ACTIVE',
    acknowledgementState: 'completed' as const,
    consumptionState: 'not_required' as const,
    purchaseTime: new Date('2026-07-01T00:00:00Z'),
    expiryTime: new Date('2026-09-01T00:00:00Z'),
    cancelAtPeriodEnd: false,
    obfuscatedAccountId: 'opaque-account',
    basePlanId: 'monthly',
    linkedPurchaseToken: null,
    latestOrderId,
    quantity: 1
  };
}

function config() {
  return {
    enabled: true,
    packageName: 'org.example.notes',
    reconciliation: { batchSize: 100, voidedLookbackHours: 72 }
  };
}

function reconciliationService(purchaseService: Record<string, unknown>, tokens: Record<string, unknown>, logger = { warn: sinon.stub() }) {
  return new GooglePlayReconciliationService(
    purchaseService as any,
    tokens as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    logger as any,
    config(),
    eventProcessorFixture({})
  );
}

function tokenRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    purchaseTokenHash: 'c'.repeat(64),
    billingAccountId: 7,
    productCode: 'example_notes',
    packageName: 'org.example.notes',
    providerEnvironment: 'test',
    productId: 'ai_credits_500',
    productType: 'one_time',
    basePlanId: null,
    linkedPurchaseTokenHash: null,
    latestOrderIdHash: 'order-hash',
    purchaseState: 'active',
    rawProviderStatus: 'PURCHASED',
    fulfillmentStatus: 'completed',
    fulfillmentErrorCode: null,
    acknowledgementState: 'not_required',
    consumptionState: 'completed',
    finalizationStatus: 'completed',
    finalizationAttempts: 1,
    finalizationErrorCode: null,
    reconciliationStatus: 'eligible',
    reconciliationAttempts: 0,
    nextReconciliationAt: null,
    reconciliationErrorCode: null,
    quarantinedAt: null,
    purchaseTime: new Date('2026-08-01T00:00:00Z'),
    expiryTime: null,
    cancelAtPeriodEnd: false,
    lastVerifiedAt: new Date('2026-08-01T00:00:00Z'),
    reportedRevision: 0,
    reportedState: null,
    voidedAt: null,
    ...overrides
  };
}
