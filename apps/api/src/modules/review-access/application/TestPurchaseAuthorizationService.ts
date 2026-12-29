import type { BillingProvider } from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { conflict, forbidden } from '../../../http/errors.js';
import type { ReviewAccessOptions } from '../domain/ReviewAccessOptions.js';
import type { ReviewAccessRepository } from '../domain/ReviewAccessRepository.js';
import type {
  TestPurchaseAuthorizationRequest,
  TestPurchaseAuthorizationResult,
  TestPurchaseFulfillmentReference,
  TestPurchaseKind
} from './ReviewAccessDtos.js';

@injectable()
export class TestPurchaseAuthorizationService {
  constructor(
    @inject(TYPES.ReviewAccessRepository) private readonly repository: ReviewAccessRepository,
    @inject(TYPES.ReviewAccessOptions) private readonly options: ReviewAccessOptions
  ) {}

  async authorize(input: {
    billingAccountId: number;
    productCode: string;
    provider: Extract<BillingProvider, 'apple' | 'google_play'>;
    providerEnvironment: 'production' | 'sandbox' | 'test';
    providerProductId: string;
    purchaseKind: TestPurchaseKind;
    providerTransactionKey: string;
    appleSandboxPeriod?: NonNullable<TestPurchaseAuthorizationRequest['appleSandboxPeriod']>;
  }): Promise<TestPurchaseAuthorizationResult> {
    if (input.providerEnvironment === 'production') return productionResult();
    if (this.options.testPurchaseAuthorizationMode === 'disabled') return disabledResult();

    const result = await this.repository.authorizeAndRecordTestPurchase({
      ...input,
      providerEnvironment: input.providerEnvironment
    });
    if (result.authorized || this.options.testPurchaseAuthorizationMode === 'audit') return result;

    forbidden(
      'This verified test purchase is not authorized for this account.',
      'test_purchase_not_authorized'
    );
  }

  async finalize(input: {
    authorization: TestPurchaseAuthorizationResult;
    billingAccountId: number;
    productCode: string;
    provider: Extract<BillingProvider, 'apple' | 'google_play'>;
    providerEnvironment: 'production' | 'sandbox' | 'test';
    providerProductId: string;
    purchaseKind: TestPurchaseKind;
    providerTransactionKey: string;
    fulfillment: TestPurchaseFulfillmentReference;
  }): Promise<void> {
    if (!input.authorization.authorized || input.authorization.consumptionId === null) return;
    if (input.providerEnvironment === 'production') return;

    const result = await this.repository.finalizeTestPurchaseConsumption({
      consumptionId: input.authorization.consumptionId,
      billingAccountId: input.billingAccountId,
      productCode: input.productCode,
      provider: input.provider,
      providerEnvironment: input.providerEnvironment,
      providerProductId: input.providerProductId,
      purchaseKind: input.purchaseKind,
      providerTransactionKey: input.providerTransactionKey,
      fulfillment: input.fulfillment
    });
    if (result === 'conflict') {
      conflict(
        'Verified test purchase fulfillment could not be finalized.',
        'test_purchase_consumption_conflict'
      );
    }
  }
}

function productionResult(): TestPurchaseAuthorizationResult {
  return { authorized: true, authorizationId: null, consumptionId: null, expiresAt: null, alreadyConsumed: false };
}

function disabledResult(): TestPurchaseAuthorizationResult {
  return { authorized: true, authorizationId: null, consumptionId: null, expiresAt: null, alreadyConsumed: false };
}
