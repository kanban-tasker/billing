import { expect } from 'chai';
import sinon from 'sinon';
import { DisputeService } from '../../../../../src/modules/disputes/application/DisputeService.js';

describe('DisputeService', () => {
  describe('list', () => {
    it('delegates filters to the dispute repository', async () => {
      const disputes = { list: sinon.stub().resolves([{ lifecycleType: 'dispute' }]) };
      const service = new DisputeService(disputes as any);

      const result = await service.list({ status: 'open', productCode: 'example_notes' });

      expect(result).to.deep.equal([{ lifecycleType: 'dispute' }]);
      expect(disputes.list.calledOnceWith({ status: 'open', productCode: 'example_notes' })).to.equal(true);
    });
  });
});
