import { db } from '../db/knex.js';
import { container } from '../di/inversify.config.js';
import { TYPES } from '../di/types.js';
import type { BillingJobWorkerService } from '../modules/jobs/application/BillingJobWorkerService.js';
import type { JobQueue } from '../modules/jobs/domain/JobQueue.js';

const jobId = `queue-validation-${Date.now()}`;
const jobType = 'checkout-maintenance.mark-expired';

await db.migrate.latest();

const queue = container.get<JobQueue>(TYPES.JobQueue);
const worker = container.get<BillingJobWorkerService>(TYPES.BillingJobWorkerService);

await queue.enqueue({ jobId, jobType, payload: { source: 'validate:queue' } });
await worker.tickOnce(1);

const jobs = await queue.list({ jobType });
const job = jobs.find((candidate) => candidate.jobId === jobId);

await db.destroy();

if (!job) {
  throw new Error(`Queue validation job ${jobId} was not found.`);
}

const summary = {
  jobId: job.jobId,
  jobType: job.jobType,
  status: job.status,
  attempts: job.attempts,
  completedAt: job.completedAt?.toISOString() ?? null
};

console.log(JSON.stringify(summary, null, 2));

if (job.status !== 'completed') {
  throw new Error(`Queue validation job ${jobId} finished with status ${job.status}.`);
}

process.exit(0);
