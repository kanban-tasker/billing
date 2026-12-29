import type { ClaimedBillingJob } from '../../../src/modules/jobs/domain/JobQueue.js';

export function job(overrides: Partial<ClaimedBillingJob> = {}): ClaimedBillingJob {
  const now = new Date();
  return {
    claim: { token: 'test-claim', owner: 'worker-1', expiresAt: new Date(Date.now() + 120_000) },
    id: 1,
    jobId: 'job-1',
    queueName: 'billing',
    jobType: 'reconciliation.run',
    payload: {},
    status: 'queued',
    attempts: 0,
    maxAttempts: 5,
    runAfter: now,
    lockedAt: null,
    lockedBy: null,
    completedAt: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}
