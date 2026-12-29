import type { AccountDeletionClaim } from './AccountDeletionRepository.js';

export type AccountDeletionSnapshotProgress = 'advanced' | 'complete' | 'attention' | 'lost';
export type AccountDeletionCleanupProgress = 'advanced' | 'ready' | 'lost';

/** Bounded durable transitions; external provider work never runs inside these transactions. */
export interface AccountDeletionProgressRepository {
  snapshot(claim: AccountDeletionClaim): Promise<AccountDeletionSnapshotProgress>;
  cleanup(claim: AccountDeletionClaim): Promise<AccountDeletionCleanupProgress>;
}
