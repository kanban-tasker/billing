import { expect } from 'chai';
import httpMocks from 'node-mocks-http';
import sinon from 'sinon';
import { ProviderEventController } from '../../../../../../src/modules/webhooks/infrastructure/http/ProviderEventController.js';

describe('ProviderEventController', () => {
  describe('reprocess', () => {
    it('routes PayPal events to PayPalWebhookService reprocessing', async () => {
      const events = { findById: sinon.stub().resolves({ id: 7, provider: 'paypal' }) };
      const stripeWebhooks = { reprocess: sinon.stub() };
      const paypalWebhooks = { reprocess: sinon.stub().resolves(undefined) };
      const appleWebhooks = { reprocess: sinon.stub() };
      const controller = new ProviderEventController(events as any, stripeWebhooks as any, paypalWebhooks as any, appleWebhooks as any);
      const req = httpMocks.createRequest({ method: 'POST', params: { id: '7' } });
      const res = httpMocks.createResponse();

      await controller.reprocess(req as any, res as any);

      expect(res.statusCode).to.equal(202);
      expect(JSON.parse(res._getData())).to.deep.equal({ accepted: true });
      expect(paypalWebhooks.reprocess.calledOnceWith(7, 'admin')).to.equal(true);
      expect(stripeWebhooks.reprocess.called).to.equal(false);
      expect(appleWebhooks.reprocess.called).to.equal(false);
    });
  });

  describe('reprocessFailed', () => {
    it('aggregates failed-event replay counts across providers', async () => {
      const events = {};
      const stripeWebhooks = { reprocessFailed: sinon.stub().resolves(1) };
      const paypalWebhooks = { reprocessFailed: sinon.stub().resolves(2) };
      const appleWebhooks = { reprocessFailed: sinon.stub().resolves(3) };
      const controller = new ProviderEventController(events as any, stripeWebhooks as any, paypalWebhooks as any, appleWebhooks as any);
      const req = httpMocks.createRequest({ method: 'POST' });
      const res = httpMocks.createResponse();

      await controller.reprocessFailed(req as any, res as any);

      expect(res.statusCode).to.equal(202);
      expect(JSON.parse(res._getData())).to.deep.equal({
        accepted: true,
        count: 6,
        providers: { stripe: 1, paypal: 2, apple: 3, google_play: 0 }
      });
    });
  });
});
