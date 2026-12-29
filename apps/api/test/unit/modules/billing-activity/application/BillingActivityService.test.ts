import { expect } from 'chai';
import sinon from 'sinon';
import { BillingActivityService } from '../../../../../src/modules/billing-activity/application/BillingActivityService.js';

describe('BillingActivityService', () => {
  describe('record', () => {
    it('delegates activity recording to the repository', async () => {
      const input = {
        productCode: 'example_notes',
        activityType: 'checkout',
        eventType: 'checkout.created',
        title: 'Checkout created'
      };
      const repository = {
        record: sinon.stub().resolves({ id: 1, ...input }),
        list: sinon.stub()
      };
      const service = new BillingActivityService(repository as any);

      const result = await service.record(input as any);

      expect(result).to.deep.equal({ id: 1, ...input });
      expect(repository.record.calledOnceWith(input)).to.equal(true);
    });
  });

  describe('list', () => {
    it('delegates filters to the repository', async () => {
      const repository = {
        record: sinon.stub(),
        list: sinon.stub().resolves([{ id: 1, activityType: 'webhook' }])
      };
      const service = new BillingActivityService(repository as any);

      const result = await service.list({ provider: 'paypal', activityType: 'webhook', search: 'capture' });

      expect(result).to.deep.equal([{ id: 1, activityType: 'webhook' }]);
      expect(repository.list.calledOnceWith({ provider: 'paypal', activityType: 'webhook', search: 'capture' })).to.equal(true);
    });
  });
});
