import { expect } from 'chai';
import httpMocks from 'node-mocks-http';
import sinon from 'sinon';
import { AppleInternalController } from '../../../../../../src/modules/apple/infrastructure/http/AppleInternalController.js';

describe('AppleInternalController', () => {
  describe('resolveTransaction', () => {
    it('returns the exact historical acknowledgement without calling a financial command', async () => {
      const result={version:1,disposition:'historical_delivery_acknowledged',finishAllowed:true,subscriptionState:'expired',
        accountScope:'41',transactionId:'served-period',environment:'sandbox',productId:'personal',productType:'Auto-Renewable Subscription'};
      const apple={resolve:sinon.stub().resolves(result),verify:sinon.stub().rejects(Error('Resolution must not fulfill a purchase'))};
      const controller=new AppleInternalController(apple as any,{} as any);
      const req=httpMocks.createRequest({method:'POST',body:{accountId:'41',signedTransactionInfo:'signed-proof',productCode:'untrusted'},
        serviceIdentity:{productCode:'example_notes'}} as any),res=httpMocks.createResponse();
      await controller.resolveTransaction(req as any,res as any);
      expect(res.statusCode).equal(200);
      expect(res.getHeader('Cache-Control')).equal('no-store');
      expect(JSON.parse(res._getData())).deep.equal(result);
      expect(apple.resolve.calledOnceWithExactly('example_notes','41','signed-proof')).equal(true);
      expect(apple.verify.called).equal(false);
    });
  });
  describe('verifyTransaction', () => {
    it('derives product code from the service identity and returns the verification result', async () => {
      const result = {
        provider: 'apple',
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        status: 'active',
        fulfilled: true
      };
      const apple = { verify: sinon.stub().resolves(result) };
      const controller = new AppleInternalController(apple as any, {} as any);
      const req = httpMocks.createRequest({
        method: 'POST',
        body: {
          accountId: 'user-1',
          accountType: 'user',
          signedTransactionInfo: 'signed-jws'
        },
        serviceIdentity: { productCode: 'example_notes' }
      } as any);
      const res = httpMocks.createResponse();

      await controller.verifyTransaction(req as any, res as any);

      expect(res.statusCode).to.equal(201);
      expect(JSON.parse(res._getData())).to.deep.equal(result);
      expect(apple.verify.calledOnceWith('example_notes', sinon.match({
        accountId: 'user-1',
        signedTransactionInfo: 'signed-jws'
      }))).to.equal(true);
    });
  });
});
