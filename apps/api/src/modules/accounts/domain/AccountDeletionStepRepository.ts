import type { AccountDeletionClaim } from './AccountDeletionRepository.js';
import type { AccountDeletionProviderResult, AccountDeletionProviderStep } from './AccountDeletionProviderStep.js';

export interface AccountDeletionStepRepository {
  next(claim: AccountDeletionClaim): Promise<AccountDeletionProviderStep | null>;
  complete(claim: AccountDeletionClaim, stepId: number, result: AccountDeletionProviderResult): Promise<boolean>;
  finishProviderCleanup(claim: AccountDeletionClaim): Promise<boolean>;
  requireAttention(claim: AccountDeletionClaim, failureCode: string): Promise<boolean>;
}
