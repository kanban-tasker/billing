import { inject, injectable } from 'inversify';
import { configService } from '../../../config.js';
import { TYPES } from '../../../di/types.js';
import type { BillingJob, ClaimedBillingJob, EnqueueJobInput, JobQueue } from '../domain/JobQueue.js';
import { JobDao } from './persistence/JobDao.js';

@injectable()
export class DatabaseJobQueue implements JobQueue {
  private readonly queueName = configService.getString('jobs.queue.name');

  constructor(@inject(TYPES.JobDao) private readonly jobs: JobDao) {}

  enqueue(input: EnqueueJobInput): Promise<BillingJob> {
    return this.jobs.enqueue(this.queueName, input);
  }

  claimDue(workerId: string, limit: number): Promise<ClaimedBillingJob[]> {
    return this.jobs.claimDue(this.queueName, workerId, limit);
  }

  renew(job: ClaimedBillingJob): Promise<boolean> {
    return this.jobs.renew(job);
  }

  complete(job: ClaimedBillingJob): Promise<boolean> {
    return this.jobs.complete(job);
  }

  defer(job: ClaimedBillingJob, nextRunAt: Date): Promise<boolean> {
    return this.jobs.defer(job, nextRunAt);
  }

  fail(job: ClaimedBillingJob, error: unknown, nextRunAt?: Date, permanent?: boolean): Promise<boolean> {
    return this.jobs.fail(job, error, nextRunAt, permanent);
  }

  list(filters?: { status?: string | undefined; jobType?: string | undefined }): Promise<BillingJob[]> {
    return this.jobs.list(filters);
  }
}
