import { expect } from 'chai';
import sinon from 'sinon';
import { JobService } from '../../../../../src/modules/jobs/application/JobService.js';

describe('JobService', () => {
  describe('list', () => {
    it('delegates job filters to the configured queue', async () => {
      const jobs = { list: sinon.stub().resolves([{ jobType: 'reconciliation.run' }]) };
      const service = new JobService(jobs as any);

      const result = await service.list({ status: 'queued', jobType: 'reconciliation.run' });

      expect(result).to.deep.equal([{ jobType: 'reconciliation.run' }]);
      expect(jobs.list.calledOnceWith({ status: 'queued', jobType: 'reconciliation.run' })).to.equal(true);
    });
  });
});
