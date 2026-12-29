import type { UsageExportClaim } from './UsageExportClaim.js';
import type { ReserveUsageInput, CommitUsageInput, ReleaseUsageInput } from './UsageLifecycle.js';
import type {
  CreateUsageMeterRequest,
  UsageCreditGrantDto,
  UsageEventDto,
  UsageMeterDto,
  UsageOutboxDto,
  UsageReserveResponse,
  UsageSummaryDto
} from '@billing/types';
import type { UsageGrantInput } from '../application/UsageDtos.js';

export interface UsageRepository {
  listMeters(): Promise<UsageMeterDto[]>;
  upsertMeter(input: CreateUsageMeterRequest): Promise<UsageMeterDto>;
  available(productCode: string, billingAccountId: number, meterCode: string): Promise<number>;
  creditBalances(
    productCode: string,
    billingAccountId: number,
    meterCode: string
  ): Promise<{
    purchasedTopUpRemaining: number;
    totalRemaining: number;
  }>;
  grantCredits(input: UsageGrantInput): Promise<UsageCreditGrantDto>;
  revokeUnspentBySource(input: {
    productCode: string;
    billingAccountId: number;
    sourceProvider: string;
    sourceType: string;
    sourceId: string;
    reason: string;
  }): Promise<{ grantId: string | null; revokedAmount: number; consumedAmount: number; alreadyRevoked?: boolean }>;
  reserve(input: ReserveUsageInput): Promise<UsageReserveResponse>;
  commit(input: CommitUsageInput): Promise<{ event: UsageEventDto; remainingQuantity: number }>;
  release(input: ReleaseUsageInput): Promise<void>;
  expireStale(now?: Date): Promise<number>;
  summary(productCode: string, accountId: string, meterCode: string): Promise<UsageSummaryDto>;
  listGrants(filters?: {
    productCode?: string | undefined;
    accountId?: string | undefined;
    meterCode?: string | undefined;
  }): Promise<UsageCreditGrantDto[]>;
  listEvents(filters?: {
    productCode?: string | undefined;
    accountId?: string | undefined;
    meterCode?: string | undefined;
    featureKey?: string | undefined;
  }): Promise<UsageEventDto[]>;
  listOutbox(filters?: { status?: string | undefined; sink?: string | undefined }): Promise<UsageOutboxDto[]>;
  retryOutbox(id: number): Promise<void>;
  claimOutbox(sink: 'metronome', limit: number, owner: string): Promise<UsageExportClaim[]>;
  renewOutbox(row: UsageExportClaim): Promise<boolean>;
  markOutboxExported(row: UsageExportClaim): Promise<boolean>;
  markOutboxFailed(row: UsageExportClaim, error: unknown, retryable: boolean, nextAttemptAt?: Date): Promise<boolean>;
}
