import { expect } from 'chai';
import sinon from 'sinon';
import { GooglePlayRtdnService } from '../../../../../src/modules/google-play/application/GooglePlayRtdnService.js';

describe('GooglePlayRtdnService', () => {
  describe('receive', () => {
    it('authenticates, persists only a token hash, and enqueues replayable processing', async () => {
      const authenticator = { verify: sinon.stub().resolves() };
      const tokens = {
        storeToken: sinon.stub().resolves({
          purchaseTokenHash: 'a'.repeat(64),
          productId: 'personal_monthly',
          productType: 'subscription'
        })
      };
      const events = { find: sinon.stub().resolves(undefined), create: sinon.stub().resolves(91) };
      const jobs = { enqueue: sinon.stub().resolves({}) };
      const metrics = { recordWebhookEvent: sinon.stub() };
      const service = new GooglePlayRtdnService(
        authenticator as any,
        tokens as any,
        { hash: sinon.stub().returns('a'.repeat(64)) } as any,
        events as any,
        jobs as any,
        metrics as any,
        config()
      );
      const data = Buffer.from(JSON.stringify({
        packageName: 'org.example.notes',
        eventTimeMillis: '1785542400000',
        subscriptionNotification: {
          notificationType: 2,
          purchaseToken: 'raw-reusable-token',
          subscriptionId: 'personal_monthly'
        }
      })).toString('base64');

      const receivedAt = Date.now();
      await service.receive('Bearer oidc', { message: { messageId: 'message-1', data } });

      expect(authenticator.verify.calledWith('Bearer oidc')).to.equal(true);
      expect(tokens.storeToken.calledWithMatch({ purchaseToken: 'raw-reusable-token' })).to.equal(true);
      const storedPayload = events.create.firstCall.args[0].payload;
      expect(storedPayload.purchaseTokenHash).to.equal('a'.repeat(64));
      expect(JSON.stringify(storedPayload)).not.to.contain('raw-reusable-token');
      expect(jobs.enqueue.calledWithMatch({
        jobType: 'google-play.rtdn.process',
        jobId: 'google-play:rtdn:message-1',
        payload: { providerEventRowId: 91 }
      })).to.equal(true);
      const runAfter = jobs.enqueue.firstCall.args[0].runAfter as Date;
      expect(runAfter).to.be.instanceOf(Date);
      expect(runAfter.getTime()).to.be.at.least(receivedAt + 2_000);
      expect(runAfter.getTime()).to.be.at.most(Date.now() + 2_000);
    });

    it('durably accepts an out-of-order void notification in the encrypted token ledger', async () => {
      const events = { find: sinon.stub().resolves(undefined), create: sinon.stub().resolves(92) };
      const jobs = { enqueue: sinon.stub().resolves({}) };
      const tokens = {
        storeToken: sinon.stub().resolves({
          purchaseTokenHash: 'b'.repeat(64),
          productId: null,
          productType: 'one_time'
        })
      };
      const service = new GooglePlayRtdnService(
        { verify: sinon.stub().resolves() } as any,
        tokens as any,
        { hash: sinon.stub().returns('b'.repeat(64)) } as any,
        events as any,
        jobs as any,
        { recordWebhookEvent: sinon.stub() } as any,
        config()
      );
      const data = Buffer.from(JSON.stringify({
        packageName: 'org.example.notes',
        eventTimeMillis: '1785542400000',
        voidedPurchaseNotification: {
          purchaseToken: 'out-of-order-void-token',
          orderId: 'order-void-1',
          productType: 2,
          refundType: 1
        }
      })).toString('base64');

      await service.receive('Bearer oidc', { message: { messageId: 'message-void', data } });

      const stored = events.create.firstCall.args[0];
      expect(stored.eventType).to.equal('voided_purchase_notification');
      expect(stored.payload).to.include({
        purchaseTokenHash: 'b'.repeat(64),
        productId: null,
        productType: 'one_time'
      });
      expect(tokens.storeToken.calledWithMatch({ purchaseToken: 'out-of-order-void-token' })).to.equal(true);
      expect(JSON.stringify(stored)).not.to.contain('out-of-order-void-token');
      expect(jobs.enqueue.calledWithMatch({ payload: { providerEventRowId: 92 } })).to.equal(true);
      expect(jobs.enqueue.firstCall.args[0].runAfter).to.equal(undefined);
    });

    it('persists and enqueues an authenticated Play Console test notification', async () => {
      const events = { find: sinon.stub().resolves(undefined), create: sinon.stub().resolves(93) };
      const jobs = { enqueue: sinon.stub().resolves({}) };
      const tokens = { storeToken: sinon.stub() };
      const service = new GooglePlayRtdnService(
        { verify: sinon.stub().resolves() } as any,
        tokens as any,
        { hash: sinon.stub() } as any,
        events as any,
        jobs as any,
        { recordWebhookEvent: sinon.stub() } as any,
        config()
      );
      const data = Buffer.from(JSON.stringify({
        packageName: 'org.example.notes',
        eventTimeMillis: '1785542400000',
        testNotification: { version: '1.0' }
      })).toString('base64');

      await service.receive('Bearer oidc', { message: { messageId: 'message-test', data } });

      expect(events.create.calledWithMatch({ eventType: 'test_notification' })).to.equal(true);
      expect(tokens.storeToken.notCalled).to.equal(true);
      expect(jobs.enqueue.calledWithMatch({ payload: { providerEventRowId: 93 } })).to.equal(true);
    });

    it('deduplicates Pub/Sub message IDs without creating a second provider event', async () => {
      const events = {
        find: sinon.stub().resolves({ id: 94 }),
        create: sinon.stub()
      };
      const jobs = { enqueue: sinon.stub().resolves({}) };
      const service = new GooglePlayRtdnService(
        { verify: sinon.stub().resolves() } as any,
        { storeToken: sinon.stub().resolves({ purchaseTokenHash: 'e'.repeat(64), productId: null, productType: 'subscription' }) } as any,
        { hash: sinon.stub() } as any,
        events as any,
        jobs as any,
        { recordWebhookEvent: sinon.stub() } as any,
        config()
      );
      const data = Buffer.from(JSON.stringify({
        packageName: 'org.example.notes',
        subscriptionNotification: { notificationType: 2, purchaseToken: 'duplicate-token' }
      })).toString('base64');

      const result = await service.receive('Bearer oidc', { message: { messageId: 'message-duplicate', data } });

      expect(result.duplicate).to.equal(true);
      expect(events.create.notCalled).to.equal(true);
      expect(jobs.enqueue.calledWithMatch({ payload: { providerEventRowId: 94 } })).to.equal(true);
    });

    it('rejects a notification for another package before persistence', async () => {
      const events = { find: sinon.stub(), create: sinon.stub() };
      const service = new GooglePlayRtdnService(
        { verify: sinon.stub().resolves() } as any,
        { storeToken: sinon.stub() } as any,
        { hash: sinon.stub() } as any,
        events as any,
        { enqueue: sinon.stub() } as any,
        { recordWebhookEvent: sinon.stub() } as any,
        config()
      );
      const data = Buffer.from(JSON.stringify({
        packageName: 'com.example.wrong',
        subscriptionNotification: { notificationType: 2, purchaseToken: 'wrong-package-token' }
      })).toString('base64');

      let thrown: unknown;
      try {
        await service.receive('Bearer oidc', { message: { messageId: 'message-wrong-package', data } });
      } catch (error) {
        thrown = error;
      }

      expect(String((thrown as Error).message)).to.contain('does not match');
      expect(events.find.notCalled).to.equal(true);
      expect(events.create.notCalled).to.equal(true);
    });
  });
});

function config() {
  return {
    enabled: true,
    packageName: 'org.example.notes',
    reconciliation: { batchSize: 100, voidedLookbackHours: 72 }
  };
}
