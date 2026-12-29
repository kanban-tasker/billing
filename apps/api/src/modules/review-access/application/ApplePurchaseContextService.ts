import type { ApplePurchaseContextResponse, BillingAccountType } from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { BillingAccountRepository } from '../../accounts/domain/BillingAccountRepository.js';
import { missedTestReasonPrefix, type ReviewAccessOptions } from '../domain/ReviewAccessOptions.js';
import type { ReviewAccessRepository } from '../domain/ReviewAccessRepository.js';

@injectable()
export class ApplePurchaseContextService {
  constructor(
    @inject(TYPES.ReviewAccessRepository) private readonly reviewAccess: ReviewAccessRepository,
    @inject(TYPES.AccountRepository) private readonly accounts: BillingAccountRepository,
    @inject(TYPES.ReviewAccessOptions) private readonly options: ReviewAccessOptions
  ) {}

  async getOrCreate(input: {
    productCode: string;
    accountId: string;
    accountType: BillingAccountType;
  }): Promise<ApplePurchaseContextResponse> {
    const account = await this.accounts.upsert({
      productCode: input.productCode,
      accountId: input.accountId,
      accountType: input.accountType
    });
    const environments = this.options.apple.verificationMode === 'dual'
      ? (['production', 'sandbox'] as const)
      : ([this.options.apple.verificationMode] as const);

    let token: string | undefined;
    for (const providerEnvironment of environments) {
      token = await this.reviewAccess.getOrCreateAppleAccountToken({
        billingAccountId: Number(account.id),
        productCode: input.productCode,
        bundleId: this.options.apple.bundleId,
        providerEnvironment,
        preferredToken: token
      });
    }

    const policy = this.options.apple.recoveryEnvironment;
    // Only the managed Staging app checks test purchase availability. Never fetch
    // or expose test permissions to a live, dual-mode or independent checkout.
    const preflight = process.env.APP_ENVIRONMENT === 'staging' &&
      this.options.apple.verificationMode === 'sandbox' && policy === 'sandbox' &&
      this.options.testPurchaseAuthorizationMode === 'enforce';
    const snapshot = preflight
      ? { sandboxSubscriptionProducts: await this.sandboxProducts(input.productCode, Number(account.id)) }
      : {};
    return { ...snapshot, appAccountToken: token!, resolutionVersion: 1, accountScope: input.accountId,
      recoveryEnvironments: environments.filter(env => policy === 'dual' || env === policy) };
  }

  private async sandboxProducts(product: string, account: number): Promise<string[]> {
    const rows = await this.reviewAccess.listTestPurchaseAuthorizations(product, account);
    const now = Date.now();
    // Leave one minute for the sheet. A revoked, consumed or expired approval
    // is always rechecked atomically against the signed purchase at verification.
    return [...new Set(rows.filter(row =>
      row.productCode === product && row.billingAccountId === account &&
      row.provider === 'apple' && row.providerEnvironment === 'sandbox' &&
      row.purchaseKind === 'subscription' && !row.reasonCode.startsWith(missedTestReasonPrefix) &&
      row.status === 'active' && !row.revokedAt && row.remainingDistinctTransactions > 0 &&
      Date.parse(row.createdAt) <= now && Date.parse(row.validFrom) <= now &&
      Date.parse(row.expiresAt) > now + 60_000
    ).map(row => row.providerProductId))].sort();
  }
}
