import { conflict } from '../../../http/errors.js';
import type { AccountDeletionLegacyAdmissionRepository } from '../domain/AccountDeletionLegacyAdmissionRepository.js';
import type { AccountDeletionIdentity, AccountDeletionSnapshot } from '../domain/AccountDeletionRepository.js';
import { AccountDeletionRequestPolicy } from './AccountDeletionRequestPolicy.js';
import type { AccountDeletionService } from './AccountDeletionService.js';
import type { BillingAccountDeletionResultDto } from '@billing/types';

export interface LegacyAccountDeletionAdmission extends Pick<AccountDeletionIdentity, 'productCode' | 'accountId'> {
  accountType: string;
}

/** Legacy callers join the durable admission and never independently dispatch provider work. */
export class AccountDeletionLegacyAdmissionBridge {
  constructor(
    private readonly operations: AccountDeletionLegacyAdmissionRepository,
    private readonly service?: AccountDeletionService
  ) {}

  async deleteAccount(input: LegacyAccountDeletionAdmission): Promise<BillingAccountDeletionResultDto> {
    const operation = this.requireCompleted(await this.accept(input));

    if (!this.service)
      throw new Error('Account deletion result service is not configured.');

    return this.service.resultDetails({ ...input, operationId: operation.operationId });
  }

  async accept(input: LegacyAccountDeletionAdmission): Promise<AccountDeletionSnapshot> {
    AccountDeletionRequestPolicy.validateIdentity({ ...input, operationId: 'legacy' });

    const result = await this.operations.acceptForAccount({
      ...input,
      fingerprint: AccountDeletionRequestPolicy.fingerprint(input)
    });

    if (result.status === 'conflict')
      conflict('Account deletion conflicts with accepted work.', 'account_deletion_conflict');

    return result.operation;
  }

  requireCompleted(operation: AccountDeletionSnapshot): AccountDeletionSnapshot {
    if (operation.status !== 'completed' || operation.stage !== 'completed' || operation.result === null) {
      conflict('Account deletion has not completed. Resume the accepted operation.', 'account_deletion_in_progress');
    }

    return operation;
  }
}
