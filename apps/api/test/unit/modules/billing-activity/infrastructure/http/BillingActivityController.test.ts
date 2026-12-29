import { expect } from 'chai';
import httpMocks from 'node-mocks-http';
import sinon from 'sinon';
import { BillingActivityController } from '../../../../../../src/modules/billing-activity/infrastructure/http/BillingActivityController.js';

describe('BillingActivityController', () => {
  describe('list', () => {
    it('normalizes query filters before listing activity', async () => {
      const activity = { list: sinon.stub().resolves([{ id: 1, title: 'Payment captured' }]) };
      const backfill = { backfillActivity: sinon.stub() };
      const controller = new BillingActivityController(activity as any, backfill as any);
      const req = httpMocks.createRequest({
        query: {
          productCode: 'example_notes',
          provider: 'paypal',
          activityType: 'capture',
          status: 'processed',
          search: 'capture'
        }
      });
      const res = httpMocks.createResponse();

      await controller.list(req as any, res as any);

      expect(JSON.parse(res._getData())).to.deep.equal({ items: [{ id: 1, title: 'Payment captured' }] });
      expect(activity.list.calledOnceWith(sinon.match({
        productCode: 'example_notes',
        provider: 'paypal',
        activityType: 'capture',
        status: 'processed',
        search: 'capture'
      }))).to.equal(true);
    });
  });

  describe('listForAccount', () => {
    it('adds the billing account id path parameter to filters', async () => {
      const activity = { list: sinon.stub().resolves([{ id: 2, title: 'Subscription active' }]) };
      const backfill = { backfillActivity: sinon.stub() };
      const controller = new BillingActivityController(activity as any, backfill as any);
      const req = httpMocks.createRequest({ params: { id: '42' }, query: { provider: 'stripe' } });
      const res = httpMocks.createResponse();

      await controller.listForAccount(req as any, res as any);

      expect(JSON.parse(res._getData())).to.deep.equal({ items: [{ id: 2, title: 'Subscription active' }] });
      expect(activity.list.calledOnceWith(sinon.match({ provider: 'stripe', billingAccountId: 42 }))).to.equal(true);
    });
  });

  describe('backfill', () => {
    it('runs the billing activity backfill service', async () => {
      const activity = { list: sinon.stub() };
      const backfill = { backfillActivity: sinon.stub().resolves({ recorded: 3, sources: { purchases: 1 } }) };
      const controller = new BillingActivityController(activity as any, backfill as any);
      const req = httpMocks.createRequest();
      const res = httpMocks.createResponse();

      await controller.backfill(req as any, res as any);

      expect(JSON.parse(res._getData())).to.deep.equal({ recorded: 3, sources: { purchases: 1 } });
      expect(backfill.backfillActivity.calledOnce).to.equal(true);
    });
  });
});
