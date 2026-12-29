import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import type { AccountDeletionClaim } from '../../domain/AccountDeletionRepository.js';
import type { AccountDeletionProviderResult, AccountDeletionProviderStep } from '../../domain/AccountDeletionProviderStep.js';
import type { AccountDeletionStepRepository } from '../../domain/AccountDeletionStepRepository.js';
import { AccountDeletionStepDao } from './AccountDeletionStepDao.js';

@injectable()
export class AccountDeletionStepRepositoryImpl implements AccountDeletionStepRepository {
  constructor(@inject(TYPES.AccountDeletionStepDao) private readonly dao: AccountDeletionStepDao) {}

  async next(claim: AccountDeletionClaim): Promise<AccountDeletionProviderStep | null> {
    const row = await this.dao.next(claim);

    return row ? this.map(row, claim) : null;
  }

  complete(claim: AccountDeletionClaim, stepId: number, result: AccountDeletionProviderResult): Promise<boolean> {
    return this.dao.complete(claim, stepId, result);
  }

  finishProviderCleanup(claim: AccountDeletionClaim): Promise<boolean> {
    return this.dao.finishProviderCleanup(claim);
  }

  requireAttention(claim: AccountDeletionClaim, failureCode: string): Promise<boolean> {
    return this.dao.requireAttention(claim, failureCode);
  }

  private map(row: Record<string, unknown>, claim: AccountDeletionClaim): AccountDeletionProviderStep {
    const common = {
      id: Number(row.id),
      deletionOperationId: claim.operationId,
      productCode: claim.productCode,
      billingAccountId: claim.billingAccountId,
      accountGeneration: claim.accountGeneration,
      resourceId: Number(row.resource_id),
      provider: String(row.provider),
      environment: String(row.provider_environment)
    };

    const request = JSON.parse(String(row.request_json)) as Record<string, unknown>;

    if (!request || !Number.isSafeInteger(common.id) || common.id <= 0 ||
      !Number.isSafeInteger(common.resourceId) || common.resourceId <= 0) {
      throw new Error('Stored deletion provider step is invalid.');
    }

    if (row.kind === 'subscription.cancel' && this.identifier(request.providerSubscriptionId) && request.mode === 'immediate') {
      return {
        ...common,
        kind: 'subscription.cancel',
        request: { providerSubscriptionId: request.providerSubscriptionId, mode: 'immediate' }
      };
    }

    if (row.kind === 'customer.anonymize' && this.identifier(request.providerCustomerId) && request.email === null && request.displayName === null) {
      return {
        ...common,
        kind: 'customer.anonymize',
        request: { providerCustomerId: request.providerCustomerId, email: null, displayName: null }
      };
    }

    throw new Error('Stored deletion provider request is invalid.');
  }

  private identifier(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 240;
  }
}
