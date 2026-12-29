import { HttpError } from '../../../http/errors.js';
import { LeaseLostError } from '../../jobs/domain/WorkLease.js';
import type { AccountDeletionIdentity, AccountDeletionRepository } from '../domain/AccountDeletionRepository.js';
import type { AccountDeletionQueueRecovery } from '../domain/AccountDeletionQueueRecovery.js';
import type { AccountDeletionRecoveryService } from './AccountDeletionRecoveryService.js';

export class AccountDeletionJobService {
  constructor(
    private readonly operations: AccountDeletionRepository,
    private readonly recovery: AccountDeletionRecoveryService,
    private readonly queueRecovery: AccountDeletionQueueRecovery
  ) {}

  async sweep(): Promise<void> {
    await this.queueRecovery.recoverDue(100);
  }

  async process(identity: AccountDeletionIdentity, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();

    const operation = await this.operations.find(identity);

    if (!operation || operation.status === 'attention')
      this.attention();

    if (operation.status === 'completed' || operation.status === 'ready_for_product_confirmation')
      return;

    let outcome = await this.recovery.process(identity.operationId, signal);
    // Advance ready batches immediately. Claims and persisted retry times remain
    // authoritative; a bounded loop preserves fairness for large accounts.
    for (let batch = 1; outcome === 'pending' && batch < 16; batch++) {
      signal.throwIfAborted();
      outcome = await this.recovery.process(identity.operationId, signal);
    }

    if (outcome === 'lost')
      throw new LeaseLostError();

    if (outcome === 'attention')
      this.attention();

    if (outcome === 'pending' || outcome === 'unclaimed') {
      throw new HttpError(409, 'Conflict', 'Account deletion continues in a later bounded batch.',
        'account_deletion_in_progress', 30);
    }
  }

  abort(): void {
    this.recovery.abort();
  }

  private attention(): never {
    throw new HttpError(503, 'Unavailable', 'Account deletion requires operator review.', 'billing_operation_attention');
  }
}
