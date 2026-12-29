import type {
  BillingPlanAccessGrantDto,
  BillingTestPurchaseAuthorizationDto,
  ProviderEnvironment
} from '@billing/types';
import type {
  CreatePlanAccessGrantInput,
  CreateTestPurchaseAuthorizationInput,
  FinalizeTestPurchaseConsumptionInput,
  TestPurchaseAuthorizationRequest,
  TestPurchaseConsumptionFinalizationResult,
  TestPurchaseAuthorizationResult
} from '../application/ReviewAccessDtos.js';

export interface ReviewAccessRepository {
  findPlanAccessGrant(id: number): Promise<BillingPlanAccessGrantDto | null>;
  listPlanAccessGrants(productCode: string, billingAccountId?: number): Promise<BillingPlanAccessGrantDto[]>;
  listUnexpiredPlanAccessGrants(productCode: string, billingAccountId: number, now?: Date): Promise<BillingPlanAccessGrantDto[]>;
  expireDuePlanAccessGrants(now?: Date): Promise<BillingPlanAccessGrantDto[]>;
  createPlanAccessGrant(input: CreatePlanAccessGrantInput & { billingAccountId: number; createdBySubject: string }): Promise<BillingPlanAccessGrantDto>;
  revokePlanAccessGrant(input: { id: number; expectedVersion: number; actorSubject: string; reasonCode: string }): Promise<BillingPlanAccessGrantDto | null>;
  listTestPurchaseAuthorizations(productCode: string, billingAccountId?: number): Promise<BillingTestPurchaseAuthorizationDto[]>;
  createTestPurchaseAuthorization(input: CreateTestPurchaseAuthorizationInput & { billingAccountId: number; createdBySubject: string }): Promise<BillingTestPurchaseAuthorizationDto>;
  revokeTestPurchaseAuthorization(input: { id: number; expectedVersion: number; actorSubject: string; reasonCode: string }): Promise<BillingTestPurchaseAuthorizationDto | null>;
  authorizeAndRecordTestPurchase(input: TestPurchaseAuthorizationRequest): Promise<TestPurchaseAuthorizationResult>;
  finalizeTestPurchaseConsumption(input: FinalizeTestPurchaseConsumptionInput): Promise<TestPurchaseConsumptionFinalizationResult>;
  getOrCreateAppleAccountToken(input: {
    billingAccountId: number;
    productCode: string;
    bundleId: string;
    providerEnvironment: Extract<ProviderEnvironment, 'production' | 'sandbox'>;
    preferredToken?: string | undefined;
  }): Promise<string>;
  findAppleAccountByToken(input: {
    bundleId: string;
    providerEnvironment: Extract<ProviderEnvironment, 'production' | 'sandbox'>;
    appAccountToken: string;
  }): Promise<Record<string, unknown> | undefined>;
  revokeAllForAccount(billingAccountId: number, actorSubject: string, reasonCode: string): Promise<void>;
}
