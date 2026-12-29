import { randomUUID } from 'node:crypto';
import { HttpError } from '../../../http/errors.js';
import { RenewableWork } from '../../jobs/application/RenewableWork.js';
import { LeaseLostError, type LeaseOptions } from '../../jobs/domain/WorkLease.js';
import type { AccountDeletionClaim, AccountDeletionRepository } from '../domain/AccountDeletionRepository.js';
import type { AccountDeletionProgressRepository } from '../domain/AccountDeletionProgressRepository.js';
import type { AccountDeletionStepRepository } from '../domain/AccountDeletionStepRepository.js';
import type { AccountDeletionProviderService } from './AccountDeletionProviderService.js';

export type AccountDeletionRecoveryResult = 'pending' | 'ready' | 'attention' | 'unclaimed' | 'lost';

/** One bounded batch per claim. The durable scheduler decides when to invoke the next batch. */
export class AccountDeletionRecoveryService {
  private readonly owner = `account-deletion-${randomUUID()}`;
  private readonly leases: RenewableWork;

  constructor(
    private readonly operations: AccountDeletionRepository,
    private readonly progress: AccountDeletionProgressRepository,
    private readonly steps: AccountDeletionStepRepository,
    private readonly providers: Pick<AccountDeletionProviderService, 'execute'>,
    options: LeaseOptions
  ) {
    this.leases = new RenewableWork(options.renewalMs);
  }

  async process(operationId: string, outerSignal?: AbortSignal): Promise<AccountDeletionRecoveryResult> {
    outerSignal?.throwIfAborted();

    const claim = await this.operations.claim(operationId, this.owner);

    if (!claim)
      return 'unclaimed';

    try {
      const result = await this.leases.run(
        () => this.operations.renew(claim),
        signal => this.advance(claim, outerSignal ? AbortSignal.any([signal, outerSignal]) : signal)
      );

      outerSignal?.throwIfAborted();

      if (result !== 'pending')
        return result;

      return await this.operations.defer(claim, 0, null) ? 'pending' : 'lost';
    } catch (error) {
      return this.failed(claim, error);
    }
  }

  abort(): void {
    this.leases.abort();
  }

  private async advance(claim: AccountDeletionClaim, signal: AbortSignal): Promise<AccountDeletionRecoveryResult> {
    signal.throwIfAborted();

    if (claim.stage === 'snapshot_subscriptions' || claim.stage === 'snapshot_customers') {
      const result = await this.progress.snapshot(claim);

      return result === 'advanced' || result === 'complete' ? 'pending' : result;
    }

    if (claim.stage === 'local_cleanup') {
      const result = await this.progress.cleanup(claim);

      return result === 'advanced' ? 'pending' : result;
    }

    if (claim.stage !== 'provider_cleanup')
      throw new Error('Account deletion stage is not executable.');

    return this.executeProviderStep(claim, signal);
  }

  private async executeProviderStep(
    claim: AccountDeletionClaim,
    signal: AbortSignal
  ): Promise<AccountDeletionRecoveryResult> {
    const step = await this.steps.next(claim);

    signal.throwIfAborted();

    if (!step)
      return await this.steps.finishProviderCleanup(claim) ? 'pending' : 'lost';

    const result = await this.providers.execute(step, signal);

    signal.throwIfAborted();

    return await this.steps.complete(claim, step.id, result) ? 'pending' : 'lost';
  }

  private async failed(claim: AccountDeletionClaim, error: unknown): Promise<AccountDeletionRecoveryResult> {
    if (error instanceof LeaseLostError)
      return 'lost';

    if (error instanceof HttpError && ['billing_operation_attention', 'billing_account_changed'].includes(error.code ?? '')) {
      return await this.steps.requireAttention(claim, error.code!) ? 'attention' : 'lost';
    }

    // The persisted provider-operation state determines replay safety on a later attempt.
    // Never copy exception text or provider payloads into deletion state.
    if (!await this.operations.defer(claim, 30_000, 'account_deletion_dependency_unavailable'))
      return 'lost';

    throw error;
  }
}
