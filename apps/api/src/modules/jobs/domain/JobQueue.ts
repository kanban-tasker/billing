import type { WorkLease } from './WorkLease.js';
export type BillingJobStatus = 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled';

export interface BillingJob {
  id: number;
  jobId: string;
  queueName: string;
  jobType: string;
  payload: unknown;
  status: BillingJobStatus;
  attempts: number;
  maxAttempts: number;
  runAfter: Date;
  lockedAt: Date | null;
  lockedBy: string | null;
  completedAt: Date | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type ClaimedBillingJob = BillingJob & { claim: WorkLease };

export interface EnqueueJobInput {
  jobType: string;
  payload?: unknown;
  jobId?: string | undefined;
  runAfter?: Date | undefined;
  maxAttempts?: number | undefined;
}

export interface JobQueue {
  enqueue(input: EnqueueJobInput): Promise<BillingJob>;
  claimDue(workerId: string, limit: number): Promise<ClaimedBillingJob[]>;
  renew(job: ClaimedBillingJob): Promise<boolean>;
  complete(job: ClaimedBillingJob): Promise<boolean>;
  defer(job: ClaimedBillingJob, nextRunAt: Date): Promise<boolean>;
  fail(job: ClaimedBillingJob, error: unknown, nextRunAt?: Date | undefined, permanent?: boolean | undefined): Promise<boolean>;
  list(filters?: { status?: string | undefined; jobType?: string | undefined }): Promise<BillingJob[]>;
}
