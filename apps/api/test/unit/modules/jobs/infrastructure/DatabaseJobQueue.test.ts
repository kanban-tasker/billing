import { expect } from 'chai';
import sinon from 'sinon';
import { DatabaseJobQueue } from '../../../../../src/modules/jobs/infrastructure/DatabaseJobQueue.js';
import { JobDao } from '../../../../../src/modules/jobs/infrastructure/persistence/JobDao.js';
import { job } from '../../../helpers/job.js';

describe('DatabaseJobQueue', () => {
  describe('enqueue/claimDue/complete/fail/list', () => {
    it('delegates to the durable DAO with the configured queue name', async () => {
      const dao = sinon.createStubInstance(JobDao);
      dao.enqueue.resolves(job());
      dao.claimDue.resolves([job()]);
      dao.complete.resolves(true);
      dao.fail.resolves(true);
      dao.list.resolves([job({ status: 'failed' })]);
      const queue = new DatabaseJobQueue(dao as any);

      await queue.enqueue({ jobType: 'reconciliation.run', payload: { provider: 'stripe' } });
      await queue.claimDue('worker-1', 3);
      await queue.complete(job({ jobId: 'job-1' }));
      await queue.fail(job({ jobId: 'job-2' }), new Error('boom'));
      const list = await queue.list({ status: 'failed' });

      expect(dao.enqueue.firstCall.args[0]).to.equal('billing');
      expect(dao.claimDue.firstCall.args).to.deep.equal(['billing', 'worker-1', 3]);
      expect(list[0]?.status).to.equal('failed');
    });
  });
});
