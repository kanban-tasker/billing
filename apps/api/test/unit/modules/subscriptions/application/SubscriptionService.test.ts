import { expect } from 'chai';
import sinon from 'sinon';
import { SubscriptionService } from '../../../../../src/modules/subscriptions/application/SubscriptionService.js';

describe('SubscriptionService', () => {
  describe('listRecent', () => {
    it('delegates filters to the subscription repository', async () => {
      const subscriptions = { listRecent: sinon.stub().resolves([{ status: 'active' }]) };
      const service = new SubscriptionService(subscriptions as any);

      const result = await service.listRecent({ status: 'active', productCode: 'example_notes' });

      expect(result).to.deep.equal([{ status: 'active' }]);
      expect(subscriptions.listRecent.calledOnceWith({ status: 'active', productCode: 'example_notes' })).to.equal(true);
    });
  });
});
