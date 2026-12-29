import type { AccountDeletionAcceptance, AccountDeletionAcceptanceResult } from './AccountDeletionRepository.js';

/** Legacy requests have no operation ID; resolve one under the same account-generation lock. */
export interface AccountDeletionLegacyAdmissionRepository {
  acceptForAccount(input: Omit<AccountDeletionAcceptance, 'operationId'>): Promise<AccountDeletionAcceptanceResult>;
}
