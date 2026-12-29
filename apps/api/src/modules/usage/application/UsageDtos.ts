import type {
  BillingProvider,
  CreateUsageGrantRequest,
  CreateUsageMeterRequest,
  UsageCommitRequest,
  UsageCommitResponse,
  UsageCreditGrantDto,
  UsageDailySummaryDto,
  UsageEventDto,
  UsageMeterDto,
  UsageOutboxDto,
  UsageQuoteRequest,
  UsageQuoteResponse,
  UsageReleaseRequest,
  UsageReserveRequest,
  UsageReserveResponse,
  UsageSummaryDto
} from '@billing/types';

export type {
  CreateUsageGrantRequest,
  CreateUsageMeterRequest,
  UsageCommitRequest,
  UsageCommitResponse,
  UsageCreditGrantDto,
  UsageDailySummaryDto,
  UsageEventDto,
  UsageMeterDto,
  UsageOutboxDto,
  UsageQuoteRequest,
  UsageQuoteResponse,
  UsageReleaseRequest,
  UsageReserveRequest,
  UsageReserveResponse,
  UsageSummaryDto
};

export interface UsageGrantInput {
  productCode: string;
  billingAccountId: number;
  meterCode: string;
  grantType: 'monthly_subscription' | 'purchased_topup' | 'admin_grant' | 'promo';
  amount: number;
  sourceProvider?: BillingProvider | 'admin' | 'promo' | null | undefined;
  sourceType?: string | null | undefined;
  sourceId?: string | null | undefined;
  periodStart?: Date | null | undefined;
  periodEnd?: Date | null | undefined;
  expiresAt?: Date | null | undefined;
  usePeriodEndAsExpiry?: boolean | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface UsageOutboxExportInput {
  limit: number;
  sink: 'metronome';
}
