import type { BillingAccessGrantType, BillingProvider } from '@billing/types';
import type { AdminIdentity } from '../../service-auth/domain/AuthTypes.js';

export type StoreContext = 'microsoft_store' | 'app_store' | 'play_store';
export type TestProviderEnvironment = 'sandbox' | 'test';
export type TestPurchaseKind = 'subscription' | 'consumable';

export interface ReviewAccessAuditContext {
  admin: AdminIdentity;
  ipAddress?: string | null | undefined;
  userAgent?: string | string[] | null | undefined;
}

export interface CreatePlanAccessGrantInput {
  productCode: string;
  externalAccountId: string;
  accountType?: 'user' | 'team' | 'organization' | 'workspace' | undefined;
  planCode: string;
  grantType: BillingAccessGrantType;
  storeContext?: StoreContext | null | undefined;
  startsAt: Date;
  expiresAt: Date;
  reasonCode: string;
  safeNote?: string | null | undefined;
  idempotencyKey: string;
}

export interface CreateTestPurchaseAuthorizationInput {
  productCode: string;
  externalAccountId: string;
  accountType?: 'user' | 'team' | 'organization' | 'workspace' | undefined;
  provider: Extract<BillingProvider, 'apple' | 'google_play'>;
  providerEnvironment: TestProviderEnvironment;
  providerProductId: string;
  purchaseKind: TestPurchaseKind;
  validFrom: Date;
  expiresAt: Date;
  maxDistinctTransactions: number;
  batchId: string;
  reasonCode: string;
  idempotencyKey: string;
}

export interface TestPurchaseAuthorizationRequest {
  billingAccountId: number;
  productCode: string;
  provider: Extract<BillingProvider, 'apple' | 'google_play'>;
  providerEnvironment: TestProviderEnvironment;
  providerProductId: string;
  purchaseKind: TestPurchaseKind;
  providerTransactionKey: string;
  /** Supplied only by the Sandbox-only Apple verifier, never from the caller's request. */
  appleSandboxPeriod?: {
    start: number;
    end: number;
    transactionKey: string;
    renewal: boolean;
    canStartNewPurchase: boolean;
  };
}

export interface TestPurchaseAuthorizationResult {
  authorized: boolean;
  authorizationId: number | null;
  consumptionId: number | null;
  expiresAt: Date | null;
  alreadyConsumed: boolean;
  /** A later Sandbox purchase on the same original subscription has its own claim. */
  replacementTransactionKey?: string;
}

export type TestPurchaseFulfillmentReference =
  | {
      kind: 'purchase';
      internalId: number;
      providerResourceId: string;
    }
  | {
      kind: 'subscription';
      internalId: number;
      providerResourceId: string;
    };

export interface FinalizeTestPurchaseConsumptionInput extends TestPurchaseAuthorizationRequest {
  consumptionId: number;
  fulfillment: TestPurchaseFulfillmentReference;
}

export type TestPurchaseConsumptionFinalizationResult = 'linked' | 'already_linked' | 'conflict';
