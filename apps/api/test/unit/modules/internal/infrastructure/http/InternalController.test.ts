import { expect } from 'chai';
import httpMocks from 'node-mocks-http';
import sinon from 'sinon';
import { InternalController } from '../../../../../../src/modules/internal/infrastructure/http/InternalController.js';

describe('InternalController', () => {
  describe('createCheckout', () => {
    it('validates the body and delegates to BillingApplicationService', async () => {
      const billing = {
        createCheckoutSession: sinon.stub().resolves({ checkoutUrl: 'https://checkout.example/session' })
      };
      const controller = new InternalController(billing as any);
      const req = httpMocks.createRequest({
        method: 'POST',
        body: {
          accountId: 'user-1',
          accountType: 'user',
          planCode: 'pro_monthly',
          successUrl: 'https://app.example/success',
          cancelUrl: 'https://app.example/cancel'
        },
        serviceIdentity: { productCode: 'example_notes' }
      } as any);
      const res = httpMocks.createResponse();

      await controller.createCheckout(req as any, res as any);

      expect(res.statusCode).to.equal(201);
      expect(JSON.parse(res._getData())).to.deep.equal({ checkoutUrl: 'https://checkout.example/session' });
      expect(billing.createCheckoutSession.calledOnceWith('example_notes', sinon.match({
        accountId: 'user-1',
        planCode: 'pro_monthly'
      }))).to.equal(true);
    });
  });

  describe('finalizeCheckout', () => {
    it('delegates provider finalization to BillingApplicationService', async () => {
      const billing = {
        finalizeCheckoutSession: sinon.stub().resolves({ status: 'completed' })
      };
      const controller = new InternalController(billing as any);
      const req = httpMocks.createRequest({
        method: 'POST',
        body: {
          provider: 'paypal',
          providerSessionId: 'ORDER-1'
        },
        serviceIdentity: { productCode: 'example_notes' }
      } as any);
      const res = httpMocks.createResponse();

      await controller.finalizeCheckout(req as any, res as any);

      expect(res.statusCode).to.equal(200);
      expect(JSON.parse(res._getData())).to.deep.equal({ status: 'completed' });
      expect(billing.finalizeCheckoutSession.calledOnceWith('example_notes', sinon.match({
        provider: 'paypal',
        providerSessionId: 'ORDER-1'
      }))).to.equal(true);
    });
  });
});
