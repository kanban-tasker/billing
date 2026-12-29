import { eventProcessorFixture } from '../../../../helpers/provider-event-processor.js';
import { expect } from 'chai';
import sinon from 'sinon';
import { AppleWebhookService } from '../../../../../../src/modules/webhooks/infrastructure/apple/AppleWebhookService.js';

describe('AppleWebhookService', () => {
  describe('handle', () => {
    for (const status of [undefined, 'received', 'processing', 'failed', 'processed']) {
    it(`handles ${status ?? 'new'} Apple events without misclassifying recovery as duplicate`, async () => {
      const events = {
        find: sinon.stub().resolves(status ? { id: 12, processing_status: status } : null),
        create: sinon.stub().resolves(12),
        findById: sinon.stub().resolves({
          id: 12,
          provider: 'apple',
          payload_json: JSON.stringify({ notification: { notificationType: 'TEST' } })
        }),
        markProcessing: sinon.stub().resolves(1),
        markProcessed: sinon.stub().resolves(1),
        markFailed: sinon.stub().resolves(1),
        recordAttempt: sinon.stub().resolves(),
        listFailed: sinon.stub().resolves([])
      };
      const provider = { verifyWebhook: sinon.stub().resolves({ provider: 'apple', providerEventId: 'APPLE-WH-1', eventType: 'TEST', payload: { notification: { notificationType: 'TEST' } } }) };
      const transactions = { processNotification: sinon.stub().resolves({ outcome: 'test_notification' }) };
      const metrics = { recordWebhookEvent: sinon.stub() };
      const service = new AppleWebhookService(
        events as any,
        { getProvider: sinon.stub().returns(provider) } as any,
        transactions as any,
        metrics as any
      , eventProcessorFixture(events));

      const result = await service.handle(Buffer.from(JSON.stringify({ signedPayload: 'signed' })));

      expect(result).to.deep.equal(status === 'processed' ? { received: true, duplicate: true } : { received: true });
      expect(events.create.called).to.equal(status === undefined);
      expect(transactions.processNotification.calledWithMatch({ notificationType: 'TEST' })).to.equal(status !== 'processed');
      expect(events.recordAttempt.calledWithMatch({ providerEventRowId: 12, status: 'processed' })).to.equal(status !== 'processed');
      expect(metrics.recordWebhookEvent.calledWithMatch({ status: 'duplicate' })).to.equal(status === 'processed');
    });
    }
  });
});
