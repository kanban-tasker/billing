import { expect } from 'chai';
import sinon from 'sinon';
import { BullMqJobQueue } from '../../../../../src/modules/jobs/infrastructure/BullMqJobQueue.js';
import { DatabaseJobQueue } from '../../../../../src/modules/jobs/infrastructure/DatabaseJobQueue.js';
import { job } from '../../../helpers/job.js';

describe('BullMqJobQueue', () => {
  describe('enqueue', () => {
    it('uses distinct stable Redis keys and preserves the original job IDs for database claims', async () => {
      const db = sinon.createStubInstance(DatabaseJobQueue);
      const add = sinon.stub().resolves({});
      const queue = new BullMqJobQueue(db as unknown as DatabaseJobQueue, () => ({ add }));
      const ids = ['schedule:minute', 'google-play:finalize:recovery:example:2', '123', 'encoded-MTIz', 'schedule:minute'];
      const keys: string[] = [];
      for (const jobId of ids) {
        db.enqueue.resolves(job({ jobId }));
        await queue.enqueue({ jobId, jobType: 'checkout-maintenance.mark-expired', payload: {} });
        expect(add.lastCall.args[1]).to.deep.equal({ jobId });
        keys.push(add.lastCall.args[2].jobId);
      }
      expect(new Set(keys).size).to.equal(4);
      expect(keys[0]).to.equal(keys[4]);
      for (const key of keys) expect(key).to.match(/^encoded-[A-Za-z0-9_-]+$/);
    });

    it('mirrors jobs into the database queue and enqueues Redis work', async () => {
      const databaseQueue = sinon.createStubInstance(DatabaseJobQueue);
      const queuedJob = job({ jobId: 'job-bull', jobType: 'checkout-maintenance.mark-expired', runAfter: new Date(Date.now() + 1000) });
      databaseQueue.enqueue.resolves(queuedJob);
      const bullQueue = { add: sinon.stub().resolves({}) };
      const queue = new BullMqJobQueue(databaseQueue as any, () => bullQueue);

      const result = await queue.enqueue({ jobType: 'checkout-maintenance.mark-expired', payload: {} });

      expect(result.jobId).to.equal('job-bull');
      expect(bullQueue.add.firstCall.args[0]).to.equal('checkout-maintenance.mark-expired');
      expect(bullQueue.add.firstCall.args[1]).to.deep.equal({ jobId: 'job-bull' });
      expect(bullQueue.add.firstCall.args[2]).to.include({ jobId: 'job-bull', attempts: 5 });
    });
  });
});
