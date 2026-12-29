import type { ProviderOperationInput } from './ProviderOperationRepository.js';

export interface ProviderOperationAccountState {
  generation: number;
  deleted: boolean;
  deletionPending: boolean;
  deletionOperationId: string | null;
}

/** Only explicitly deletion-owned cleanup may operate behind the account admission fence. */
export function providerOperationAccountEligible(
  input: ProviderOperationInput,
  account: ProviderOperationAccountState
): boolean {
  if (input.accountGeneration !== account.generation)
    return false;

  const deletion = input.kind === 'account-delete.subscription.cancel' ||
    input.kind === 'account-delete.customer.anonymize';

  if (!deletion)
    return !input.deletionOperationId && !account.deleted && !account.deletionPending;

  return Boolean(input.deletionOperationId && account.deleted && account.deletionPending &&
    input.deletionOperationId === account.deletionOperationId);
}
