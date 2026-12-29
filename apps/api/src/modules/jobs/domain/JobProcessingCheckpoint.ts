import type { ClaimedBillingJob } from './JobQueue.js';

export interface JobProcessingCheckpoint {
  beforeJob(job: ClaimedBillingJob, signal: AbortSignal): Promise<void>;
}
