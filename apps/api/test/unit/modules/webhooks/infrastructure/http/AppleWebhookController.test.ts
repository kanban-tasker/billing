import { expect } from 'chai';
import httpMocks from 'node-mocks-http';
import sinon from 'sinon';
import { AppleWebhookController } from '../../../../../../src/modules/webhooks/infrastructure/http/AppleWebhookController.js';

describe('AppleWebhookController', () => {
  describe('receive', () => {
    it('passes the raw request body to AppleWebhookService', async () => {
      const body = Buffer.from(JSON.stringify({ signedPayload: 'jws' }));
      const webhooks = { handle: sinon.stub().resolves({ received: true }) };
      const controller = new AppleWebhookController(webhooks as any);
      const req = httpMocks.createRequest({ method: 'POST', body });
      const res = httpMocks.createResponse();

      await controller.receive(req as any, res as any);

      expect(res.statusCode).to.equal(200);
      expect(JSON.parse(res._getData())).to.deep.equal({ received: true });
      expect(webhooks.handle.calledOnceWith(body)).to.equal(true);
    });
  });
});
