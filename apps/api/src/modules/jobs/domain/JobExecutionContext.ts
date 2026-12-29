import type { ClaimedBillingJob } from './JobQueue.js';
export interface JobExecutionContext {
  run<T>(job: ClaimedBillingJob, operation: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}
