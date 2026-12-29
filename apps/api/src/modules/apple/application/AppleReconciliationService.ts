import type { AppleStatusOptions, AppleStatusQueue, AppleStatusTarget } from '../domain/AppleStatusQueue.js';
import type { AppleTransactionService } from './AppleTransactionService.js';
import type { BillingJob } from '../../jobs/domain/JobQueue.js';
import type { LoggerService } from '../../../logging/LoggerService.js';

export class AppleReconciliationService {
  constructor(
    private readonly queue: AppleStatusQueue,
    private readonly transactions: Pick<AppleTransactionService, 'reconcileSubscription'>,
    private readonly options: AppleStatusOptions,
    private readonly logger: LoggerService
  ) {}

  private environments(): AppleStatusTarget['environment'][] {
    const { enabled, mode, enforceTestPurchases, staging } = this.options;
    const environments: AppleStatusTarget['environment'][] = [];
    if (enabled && !staging && (mode === 'production' || mode === 'dual')) environments.push('production');
    if (enabled && enforceTestPurchases && (mode === 'sandbox' || mode === 'dual')) environments.push('sandbox');
    return environments;
  }

  async enqueueDue(signal: AbortSignal): Promise<number> {
    signal.throwIfAborted();
    const environments = this.environments();
    if (!environments.length) return 0;
    return this.queue.schedule(environments, this.options.batchSize);
  }

  async check(job: BillingJob, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const environments = this.environments();
    if (!environments.length) return;
    const target = await this.queue.target(job, environments);
    if (!target || !environments.includes(target.environment)) return;
    signal.throwIfAborted();
    // The queue retries provider failures. Never infer expiry from failed transport or verification.
    const result = await this.transactions.reconcileSubscription(target, signal);
    if (result.outcome === 'review') {
      this.logger.warn('Apple subscription needs reconciliation review.', {
        jobRecordId: job.id, jobType: job.jobType, provider: 'apple', outcome: 'review'
      });
    }
  }
}
