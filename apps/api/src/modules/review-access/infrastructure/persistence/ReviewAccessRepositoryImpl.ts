import type {
  BillingPlanAccessGrantDto,
  BillingTestPurchaseAuthorizationDto
} from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { toIso } from '../../../shared/mappers.js';
import type {
  CreatePlanAccessGrantInput,
  CreateTestPurchaseAuthorizationInput,
  FinalizeTestPurchaseConsumptionInput,
  TestPurchaseAuthorizationRequest,
  TestPurchaseConsumptionFinalizationResult,
  TestPurchaseAuthorizationResult
} from '../../application/ReviewAccessDtos.js';
import type { ReviewAccessRepository } from '../../domain/ReviewAccessRepository.js';
import { ReviewAccessDao } from './ReviewAccessDao.js';

@injectable()
export class ReviewAccessRepositoryImpl implements ReviewAccessRepository {
  constructor(@inject(TYPES.ReviewAccessDao) private readonly dao: ReviewAccessDao) {}

  async findPlanAccessGrant(id: number): Promise<BillingPlanAccessGrantDto | null> {
    const row = await this.dao.findPlanAccessGrant(id);
    return row ? toPlanAccessGrant(row) : null;
  }

  async listPlanAccessGrants(productCode: string, billingAccountId?: number): Promise<BillingPlanAccessGrantDto[]> {
    return (await this.dao.listPlanAccessGrants(productCode, billingAccountId)).map(toPlanAccessGrant);
  }

  async listUnexpiredPlanAccessGrants(productCode: string, billingAccountId: number, now = new Date()): Promise<BillingPlanAccessGrantDto[]> {
    return (await this.dao.listUnexpiredPlanAccessGrants(productCode, billingAccountId, now)).map(toPlanAccessGrant);
  }

  async expireDuePlanAccessGrants(now = new Date()): Promise<BillingPlanAccessGrantDto[]> {
    return (await this.dao.expireDuePlanAccessGrants(now)).map(toPlanAccessGrant);
  }

  async createPlanAccessGrant(input: CreatePlanAccessGrantInput & { billingAccountId: number; createdBySubject: string }): Promise<BillingPlanAccessGrantDto> {
    return toPlanAccessGrant(await this.dao.createPlanAccessGrant(input));
  }

  async revokePlanAccessGrant(input: { id: number; expectedVersion: number; actorSubject: string; reasonCode: string }): Promise<BillingPlanAccessGrantDto | null> {
    const row = await this.dao.revokePlanAccessGrant(input);
    return row ? toPlanAccessGrant(row) : null;
  }

  async listTestPurchaseAuthorizations(productCode: string, billingAccountId?: number): Promise<BillingTestPurchaseAuthorizationDto[]> {
    return (await this.dao.listTestPurchaseAuthorizations(productCode, billingAccountId)).map(toTestPurchaseAuthorization);
  }

  async createTestPurchaseAuthorization(input: CreateTestPurchaseAuthorizationInput & { billingAccountId: number; createdBySubject: string }): Promise<BillingTestPurchaseAuthorizationDto> {
    return toTestPurchaseAuthorization(await this.dao.createTestPurchaseAuthorization(input));
  }

  async revokeTestPurchaseAuthorization(input: { id: number; expectedVersion: number; actorSubject: string; reasonCode: string }): Promise<BillingTestPurchaseAuthorizationDto | null> {
    const row = await this.dao.revokeTestPurchaseAuthorization(input);
    return row ? toTestPurchaseAuthorization(row) : null;
  }

  authorizeAndRecordTestPurchase(input: TestPurchaseAuthorizationRequest): Promise<TestPurchaseAuthorizationResult> {
    return this.dao.authorizeAndRecordTestPurchase(input);
  }

  finalizeTestPurchaseConsumption(input: FinalizeTestPurchaseConsumptionInput): Promise<TestPurchaseConsumptionFinalizationResult> {
    return this.dao.finalizeTestPurchaseConsumption(input);
  }

  getOrCreateAppleAccountToken(input: Parameters<ReviewAccessDao['getOrCreateAppleAccountToken']>[0]): Promise<string> {
    return this.dao.getOrCreateAppleAccountToken(input);
  }

  findAppleAccountByToken(input: Parameters<ReviewAccessDao['findAppleAccountByToken']>[0]): Promise<Record<string, unknown> | undefined> {
    return this.dao.findAppleAccountByToken(input);
  }

  revokeAllForAccount(billingAccountId: number, actorSubject: string, reasonCode: string): Promise<void> {
    return this.dao.revokeAllForAccount(billingAccountId, actorSubject, reasonCode);
  }
}

function toPlanAccessGrant(row: Record<string, unknown>): BillingPlanAccessGrantDto {
  const status = effectiveStatus(String(row.status), row.expires_at);
  return {
    id: Number(row.id),
    billingAccountId: Number(row.billing_account_id),
    productCode: String(row.product_code),
    planCode: String(row.plan_code),
    grantType: String(row.grant_type) as BillingPlanAccessGrantDto['grantType'],
    storeContext: nullableString(row.store_context) as BillingPlanAccessGrantDto['storeContext'],
    status,
    startsAt: toIso(row.starts_at),
    expiresAt: toIso(row.expires_at),
    reasonCode: String(row.reason_code),
    safeNote: nullableString(row.safe_note),
    idempotencyKey: String(row.idempotency_key),
    version: Number(row.version),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    revokedAt: row.revoked_at ? toIso(row.revoked_at) : null
  };
}

function toTestPurchaseAuthorization(row: Record<string, unknown>): BillingTestPurchaseAuthorizationDto {
  const consumed = Number(row.consumed_distinct_transactions ?? 0);
  const maximum = Number(row.max_distinct_transactions);
  return {
    id: Number(row.id),
    billingAccountId: Number(row.billing_account_id),
    productCode: String(row.product_code),
    provider: String(row.provider) as BillingTestPurchaseAuthorizationDto['provider'],
    providerEnvironment: String(row.provider_environment) as BillingTestPurchaseAuthorizationDto['providerEnvironment'],
    providerProductId: String(row.provider_product_id),
    purchaseKind: String(row.purchase_kind) as BillingTestPurchaseAuthorizationDto['purchaseKind'],
    validFrom: toIso(row.valid_from),
    expiresAt: toIso(row.expires_at),
    status: effectiveStatus(String(row.status), row.expires_at),
    maxDistinctTransactions: maximum,
    consumedDistinctTransactions: consumed,
    remainingDistinctTransactions: Math.max(0, maximum - consumed),
    batchId: String(row.batch_id),
    reasonCode: String(row.reason_code),
    version: Number(row.version),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    revokedAt: row.revoked_at ? toIso(row.revoked_at) : null
  };
}

function effectiveStatus(value: string, expiresAt: unknown): 'active' | 'revoked' | 'expired' {
  if (value === 'revoked') return 'revoked';
  return new Date(toIso(expiresAt)).getTime() <= Date.now() ? 'expired' : 'active';
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}
