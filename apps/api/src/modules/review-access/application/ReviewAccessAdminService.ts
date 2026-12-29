import type {
  BillingPlanAccessGrantDto,
  BillingTestPurchaseAuthorizationDto
} from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { badRequest, conflict, notFound } from '../../../http/errors.js';
import type { BillingAccountRepository } from '../../accounts/domain/BillingAccountRepository.js';
import type { AuditLogRepository } from '../../audit-logs/domain/AuditLogRepository.js';
import type { PlanRepository } from '../../plans/domain/PlanRepository.js';
import { ProductEventService } from '../../product-events/application/ProductEventService.js';
import { GetBillingStatusUseCase } from '../../subscriptions/application/GetBillingStatusUseCase.js';
import { UsageService } from '../../usage/application/UsageService.js';
import type {
  CreatePlanAccessGrantInput,
  CreateTestPurchaseAuthorizationInput,
  ReviewAccessAuditContext
} from './ReviewAccessDtos.js';
import type { ReviewAccessRepository } from '../domain/ReviewAccessRepository.js';

@injectable()
export class ReviewAccessAdminService {
  constructor(
    @inject(TYPES.ReviewAccessRepository) private readonly reviewAccess: ReviewAccessRepository,
    @inject(TYPES.AccountRepository) private readonly accounts: BillingAccountRepository,
    @inject(TYPES.PlanRepository) private readonly plans: PlanRepository,
    @inject(TYPES.AuditLogRepository) private readonly audit: AuditLogRepository,
    @inject(TYPES.ProductEventService) private readonly productEvents: ProductEventService,
    @inject(TYPES.UsageService) private readonly usage: UsageService,
    @inject(TYPES.GetBillingStatusUseCase) private readonly status: GetBillingStatusUseCase
  ) {}

  async resolveAccount(productCode: string, externalAccountId: string, createIfMissing = false) {
    let account = await this.accounts.findRow(productCode, externalAccountId);
    if (!account && createIfMissing) {
      account = await this.accounts.upsert({
        productCode,
        accountId: externalAccountId,
        accountType: 'user'
      });
    }
    if (!account) notFound('Billing account was not found.');
    return {
      billingAccountId: Number(account.id),
      productCode: String(account.product_code),
      externalAccountId: String(account.external_account_id),
      externalAccountType: String(account.external_account_type)
    };
  }

  async inspect(productCode: string, externalAccountId: string) {
    const account = await this.resolveAccount(productCode, externalAccountId, false);
    return {
      account,
      effectiveAccess: await this.status.execute(productCode, externalAccountId),
      planAccessGrants: await this.reviewAccess.listPlanAccessGrants(productCode, account.billingAccountId),
      testPurchaseAuthorizations: await this.reviewAccess.listTestPurchaseAuthorizations(productCode, account.billingAccountId)
    };
  }

  listPlanAccessGrants(productCode: string, billingAccountId?: number): Promise<BillingPlanAccessGrantDto[]> {
    return this.reviewAccess.listPlanAccessGrants(productCode, billingAccountId);
  }

  async createPlanAccessGrant(input: CreatePlanAccessGrantInput, context: ReviewAccessAuditContext): Promise<BillingPlanAccessGrantDto> {
    validateSharedInput(input.reasonCode, input.idempotencyKey, input.startsAt, input.expiresAt);
    if (input.safeNote && input.safeNote.length > 500) badRequest('Safe note must be at most 500 characters.');
    const plan = await this.plans.find(input.productCode, input.planCode);
    if (!plan?.enabled || input.planCode === 'free') badRequest('An enabled paid plan is required.');
    const account = await this.resolveAccount(input.productCode, input.externalAccountId, true);
    const grant = await this.reviewAccess.createPlanAccessGrant({
      ...input,
      billingAccountId: account.billingAccountId,
      createdBySubject: context.admin.subject
    });
    await this.audit.record({
      admin: context.admin,
      action: 'plan_access_grant.create',
      resourceType: 'plan_access_grant',
      resourceId: grant.id,
      after: grant,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent
    });
    await this.usage.grantPlanAccessCredits({
      productCode: grant.productCode,
      planCode: grant.planCode,
      billingAccountId: grant.billingAccountId,
      grantId: grant.id,
      startsAt: new Date(grant.startsAt),
      expiresAt: new Date(grant.expiresAt)
    });
    await this.publishPlanAccessChange(account.externalAccountId, grant, 'activated');
    return grant;
  }

  async revokePlanAccessGrantForProduct(productCode: string, input: {
    id: number;
    expectedVersion: number;
    reasonCode: string;
  }, context: ReviewAccessAuditContext): Promise<BillingPlanAccessGrantDto> {
    validateReason(input.reasonCode);
    const before = (await this.reviewAccess.listPlanAccessGrants(productCode)).find((candidate) => candidate.id === input.id);
    if (!before) notFound('Plan access grant was not found.');
    return this.revokeKnownPlanAccessGrant(before, input.expectedVersion, input.reasonCode, context);
  }

  listTestPurchaseAuthorizations(productCode: string, billingAccountId?: number): Promise<BillingTestPurchaseAuthorizationDto[]> {
    return this.reviewAccess.listTestPurchaseAuthorizations(productCode, billingAccountId);
  }

  async createTestPurchaseAuthorization(
    input: CreateTestPurchaseAuthorizationInput,
    context: ReviewAccessAuditContext
  ): Promise<BillingTestPurchaseAuthorizationDto> {
    validateSharedInput(input.reasonCode, input.idempotencyKey, input.validFrom, input.expiresAt);
    if (input.maxDistinctTransactions < 1 || input.maxDistinctTransactions > 20) {
      badRequest('Maximum distinct transactions must be between 1 and 20.');
    }
    const account = await this.resolveAccount(input.productCode, input.externalAccountId, true);
    const authorization = await this.reviewAccess.createTestPurchaseAuthorization({
      ...input,
      billingAccountId: account.billingAccountId,
      createdBySubject: context.admin.subject
    });
    await this.audit.record({
      admin: context.admin,
      action: 'test_purchase_authorization.create',
      resourceType: 'test_purchase_authorization',
      resourceId: authorization.id,
      after: authorization,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent
    });
    return authorization;
  }

  async revokeTestPurchaseAuthorization(productCode: string, input: {
    id: number;
    expectedVersion: number;
    reasonCode: string;
  }, context: ReviewAccessAuditContext): Promise<BillingTestPurchaseAuthorizationDto> {
    validateReason(input.reasonCode);
    const before = (await this.reviewAccess.listTestPurchaseAuthorizations(productCode)).find((candidate) => candidate.id === input.id);
    if (!before) notFound('Test-purchase authorization was not found.');
    const after = await this.reviewAccess.revokeTestPurchaseAuthorization({
      id: input.id,
      expectedVersion: input.expectedVersion,
      actorSubject: context.admin.subject,
      reasonCode: input.reasonCode
    });
    if (!after) conflict('The authorization changed. Refresh and try again.', 'optimistic_concurrency_conflict');
    await this.audit.record({
      admin: context.admin,
      action: 'test_purchase_authorization.revoke',
      resourceType: 'test_purchase_authorization',
      resourceId: after.id,
      before,
      after,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent
    });
    return after;
  }

  private async revokeKnownPlanAccessGrant(
    before: BillingPlanAccessGrantDto,
    expectedVersion: number,
    reasonCode: string,
    context: ReviewAccessAuditContext
  ): Promise<BillingPlanAccessGrantDto> {
    const after = await this.reviewAccess.revokePlanAccessGrant({
      id: before.id,
      expectedVersion,
      actorSubject: context.admin.subject,
      reasonCode
    });
    if (!after) conflict('The grant changed. Refresh and try again.', 'optimistic_concurrency_conflict');
    await this.usage.revokePlanAccessCredits({
      productCode: after.productCode,
      billingAccountId: after.billingAccountId,
      grantId: after.id,
      reason: reasonCode
    });
    await this.audit.record({
      admin: context.admin,
      action: 'plan_access_grant.revoke',
      resourceType: 'plan_access_grant',
      resourceId: after.id,
      before,
      after,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent
    });
    const account = await this.accounts.findById(after.billingAccountId);
    if (account) await this.publishPlanAccessChange(String(account.external_account_id), after, 'revoked');
    return after;
  }

  private async publishPlanAccessChange(
    externalAccountId: string,
    grant: BillingPlanAccessGrantDto,
    outcome: 'activated' | 'revoked'
  ): Promise<void> {
    await this.productEvents.publish({
      productCode: grant.productCode,
      billingAccountId: grant.billingAccountId,
      eventType: 'plan_access.changed',
      idempotencyKey: `plan_access.${outcome}:${grant.id}:${grant.version}`,
      source: {
        provider: 'complimentary',
        resourceType: 'plan_access_grant',
        resourceId: String(grant.id)
      },
      payload: {
        accountId: externalAccountId,
        planCode: grant.planCode,
        accessSource: 'complimentary',
        accessGrantType: grant.grantType,
        accessExpiresAt: grant.expiresAt,
        outcome
      }
    });
  }
}

function validateSharedInput(reasonCode: string, idempotencyKey: string, startsAt: Date, expiresAt: Date): void {
  validateReason(reasonCode);
  if (!/^[A-Za-z0-9._:-]{8,240}$/.test(idempotencyKey)) badRequest('A stable idempotency key is required.');
  if (!Number.isFinite(startsAt.getTime()) || !Number.isFinite(expiresAt.getTime()) || expiresAt <= startsAt) {
    badRequest('Expiry must be after the start time.');
  }
}

function validateReason(reasonCode: string): void {
  if (!/^[a-z0-9._-]{3,80}$/.test(reasonCode)) badRequest('A bounded reason code is required.');
}
