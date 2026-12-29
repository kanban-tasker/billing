import { Queue } from 'bullmq';
import { inject, injectable, unmanaged } from 'inversify';
import { configService } from '../../../config.js';
import { TYPES } from '../../../di/types.js';
import type { BillingJob, ClaimedBillingJob, EnqueueJobInput, JobQueue } from '../domain/JobQueue.js';
import { DatabaseJobQueue } from './DatabaseJobQueue.js';

export interface BullMqQueueLike {
  add(name: string, data: unknown, options: { jobId: string; delay: number; attempts: number; backoff: { type: 'exponential'; delay: number } }): Promise<unknown>;
}

export type BullMqQueueFactory = (name: string, redisUrl: string | undefined) => BullMqQueueLike;

@injectable()
export class BullMqJobQueue implements JobQueue {
  private readonly queue: BullMqQueueLike;

  constructor(
    @inject(TYPES.DatabaseJobQueue) private readonly databaseQueue: DatabaseJobQueue,
    @unmanaged() queueFactory: BullMqQueueFactory = createBullMqQueue
  ) {
    const redisUrl = configService.getOptionalString('jobs.queue.redisUrl');
    this.queue = queueFactory(configService.getString('jobs.queue.name'), redisUrl);
  }

  async enqueue(input: EnqueueJobInput): Promise<BillingJob> {
    const job = await this.databaseQueue.enqueue(input);
    await this.queue.add(job.jobType, { jobId: job.jobId }, {
      jobId: redisJobId(job.jobId),
      delay: Math.max(0, job.runAfter.getTime() - Date.now()),
      attempts: job.maxAttempts,
      backoff: { type: 'exponential', delay: configService.getNumber('jobs.queue.retryBackoffMs') }
    });
    return job;
  }

  claimDue(workerId: string, limit: number): Promise<ClaimedBillingJob[]> {
    return this.databaseQueue.claimDue(workerId, limit);
  }

  renew(job: ClaimedBillingJob): Promise<boolean> {
    return this.databaseQueue.renew(job);
  }

  complete(job: ClaimedBillingJob): Promise<boolean> {
    return this.databaseQueue.complete(job);
  }

  defer(job: ClaimedBillingJob, nextRunAt: Date): Promise<boolean> {
    return this.databaseQueue.defer(job, nextRunAt);
  }

  fail(job: ClaimedBillingJob, error: unknown, nextRunAt?: Date, permanent?: boolean): Promise<boolean> {
    return this.databaseQueue.fail(job, error, nextRunAt, permanent);
  }

  list(filters?: { status?: string | undefined; jobType?: string | undefined }): Promise<BillingJob[]> {
    return this.databaseQueue.list(filters);
  }
}

// BullMQ reserves numeric IDs and colons. Keep database IDs in the payload,
// including the multi-part IDs used by purchase recovery and scheduled jobs.
function redisJobId(id: string): string {
  if (!id.includes(':') && !/^-?\d+$/.test(id) && !id.startsWith('encoded-')) return id;
  return 'encoded-' + Buffer.from(id, 'utf8').toString('base64url');
}

function createBullMqQueue(name: string, redisUrl: string | undefined): BullMqQueueLike {
  return new Queue(name, {
    connection: redisUrl ? { url: redisUrl } : { host: '127.0.0.1', port: 6379 }
  });
}
