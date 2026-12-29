import { expect } from 'chai';
import httpMocks from 'node-mocks-http';
import sinon from 'sinon';
import { RefundController } from '../../../../../../src/modules/refunds/infrastructure/http/RefundController.js';

describe('RefundController', () => {
  describe('list', () => {
    it('normalizes query filters before listing refunds', async () => {
      const refunds = { list: sinon.stub().resolves([{ id: 1, status: 'succeeded' }]) };
      const controller = new RefundController(refunds as any);
      const req = httpMocks.createRequest({
        query: { billingAccountId: '10', externalAccountId: ' user-1 ', status: 'succeeded' }
      });
      const res = httpMocks.createResponse();

      await controller.list(req as any, res as any);

      expect(JSON.parse(res._getData())).to.deep.equal({ items: [{ id: 1, status: 'succeeded' }] });
      expect(refunds.list.calledOnceWith(sinon.match({
        billingAccountId: 10,
        externalAccountId: 'user-1',
        status: 'succeeded'
      }))).to.equal(true);
    });
  });

  describe('refundPurchase', () => {
    it('starts a refund for the requested purchase with admin context', async () => {
      const refunds = { refundPurchase: sinon.stub().resolves({ accepted: true }) };
      const controller = new RefundController(refunds as any);
      const adminIdentity = { subject: 'admin-1', email: 'admin@example.com', roles: ['provider-manager'] };
      const req = httpMocks.createRequest({
        method: 'POST',
        params: { id: '42' },
        body: { reason: 'requested_by_customer' },
        headers: { 'user-agent': 'unit-test' },
        adminIdentity
      } as any);
      Object.defineProperty(req, 'ip', { value: '127.0.0.1' });
      const res = httpMocks.createResponse();

      await controller.refundPurchase(req as any, res as any);

      expect(res.statusCode).to.equal(202);
      expect(JSON.parse(res._getData())).to.deep.equal({ accepted: true });
      expect(refunds.refundPurchase.calledOnceWith(sinon.match({
        purchaseId: 42,
        admin: adminIdentity,
        reason: 'requested_by_customer',
        ipAddress: '127.0.0.1',
        userAgent: 'unit-test'
      }))).to.equal(true);
    });
  });
});
