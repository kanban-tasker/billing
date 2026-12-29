import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { conflict, notFound } from '../../../http/errors.js';
import { AccountDeletionRequestPolicy } from './AccountDeletionRequestPolicy.js';
import type { BillingAccountDeletionResultDto, BillingProvider } from '@billing/types';
import type {
  AccountDeletionIdentity, AccountDeletionRepository, AccountDeletionSnapshot
} from '../domain/AccountDeletionRepository.js';

export interface RequestAccountDeletion extends AccountDeletionIdentity {
  accountType: string;
}

@injectable()
export class AccountDeletionService {
  constructor(@inject(TYPES.AccountDeletionRepository) private readonly operations: AccountDeletionRepository) {}

  async accept(input: RequestAccountDeletion): Promise<AccountDeletionSnapshot> {
    AccountDeletionRequestPolicy.validateIdentity(input);

    const fingerprint = AccountDeletionRequestPolicy.fingerprint(input);
    const result = await this.operations.accept({ ...input, fingerprint });

    if (result.status === 'conflict')
      conflict('Deletion identity or account state conflicts with accepted work.', 'account_deletion_conflict');

    return result.operation;
  }

  async status(identity: AccountDeletionIdentity): Promise<AccountDeletionSnapshot> {
    AccountDeletionRequestPolicy.validateIdentity(identity);

    const result = await this.operations.find(identity);

    if (!result)
      notFound('Account deletion operation was not found.');

    return result;
  }

  async confirm(identity: AccountDeletionIdentity): Promise<AccountDeletionSnapshot> {
    AccountDeletionRequestPolicy.validateIdentity(identity);
    await this.status(identity);

    if (!await this.operations.confirmProductDeletion(identity)) {
      conflict('Billing deletion is not ready for product completion.', 'account_deletion_not_ready');
    }

    return this.status(identity);
  }

  async resultDetails(identity: AccountDeletionIdentity): Promise<BillingAccountDeletionResultDto> {
    const operation = await this.status(identity);

    if (!['ready_for_product_confirmation', 'completed'].includes(operation.status) || operation.result === null) {
      conflict('Billing deletion results are not ready.', 'account_deletion_not_ready');
    }

    const canceled = await this.operations.readCanceledSubscriptions(identity);

    if (canceled === null || canceled.length !== operation.result.canceledSubscriptionCount) {
      throw new Error('Account deletion result does not match its immutable provider outcomes.');
    }

    const canceledSubscriptions = canceled.map(item => {
      if (!['stripe', 'paypal', 'apple', 'google_play'].includes(item.provider)) {
        throw new Error('Account deletion result provider is unsupported.');
      }

      return { ...item, provider: item.provider as BillingProvider };
    });

    return {
      productCode: identity.productCode,
      accountId: identity.accountId,
      deleted: true,
      contactAnonymized: operation.result.contactAnonymized,
      canceledSubscriptions,
      warningCodes: [...operation.result.warningCodes],
      warnings: operation.result.warningCodes.map(deletionWarning)
    };
  }

}

function deletionWarning(code: string): string {
  switch (code) {
    case 'apple_subscription_external_management_required':
      return 'Apple App Store subscriptions cannot be canceled by Example Notes. The user must manage the subscription in Apple account settings.';
    case 'google_play_subscription_external_management_required':
      return 'Google Play subscriptions cannot be canceled by Example Notes. The user must manage the subscription in Google Play.';
    case 'billing_provider_cancel_not_supported':
      return 'A billing provider does not support subscription cancellation through Billing.';
    case 'billing_provider_contact_anonymization_not_supported':
      return 'A billing provider does not support contact anonymization through Billing.';
    default:
      return 'A billing deletion outcome requires operator review.';
  }
}
