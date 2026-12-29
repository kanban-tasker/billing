import { createHash } from 'node:crypto';
import { badRequest } from '../../../http/errors.js';
import type { AccountDeletionIdentity } from '../domain/AccountDeletionRepository.js';

export class AccountDeletionRequestPolicy {
  static validateIdentity(identity: AccountDeletionIdentity): void {
    if (typeof identity.productCode !== 'string' || !identity.productCode || identity.productCode.length > 120 ||
      typeof identity.accountId !== 'string' || !identity.accountId || identity.accountId.length > 240 ||
      typeof identity.operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(identity.operationId)) {
      badRequest('Account deletion identity is invalid.');
    }
  }

  static fingerprint(input: Pick<AccountDeletionIdentity, 'productCode' | 'accountId'> & { accountType: string }): string {
    if (!['user', 'team', 'organization', 'workspace'].includes(input.accountType))
      badRequest('Account type is invalid.');

    return createHash('sha256').update(JSON.stringify({
      version: 1,
      productCode: input.productCode,
      accountId: input.accountId,
      accountType: input.accountType
    })).digest('hex');
  }
}
