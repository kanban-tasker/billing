import { expect } from 'chai';
import sinon from 'sinon';
import { ProviderEventService } from '../../../../../src/modules/webhooks/application/ProviderEventService.js';

describe('ProviderEventService', () => {
  describe('listRecent/listAttempts/findById', () => {
    it('delegates event queries to the repository', async () => {
      const events = {
        listRecent: sinon.stub().resolves([{ id: 1 }]),
        listAttempts: sinon.stub().resolves([{ id: 2 }]),
        findById: sinon.stub().resolves({ id: 3 })
      };
      const service = new ProviderEventService(events as any);

      expect(await service.listRecent()).to.deep.equal([{ id: 1 }]);
      expect(await service.listAttempts(10)).to.deep.equal([{ id: 2 }]);
      expect(await service.findById(11)).to.deep.equal({ id: 3 });
      expect(events.listAttempts.calledWith(10)).to.equal(true);
      expect(events.findById.calledWith(11)).to.equal(true);
    });
  });
});
