import type { UsageCommitRequest, UsageReserveRequest } from '@billing/types';

/** Validated identity and quantities for an account-serialized reservation. */
export type ReserveUsageInput = UsageReserveRequest & {
  productCode: string;
  billingAccountId: number;
  externalAccountId: string;
  meterCode: string;
  quantity: number;
  expiresAt: Date;
};

export type CommitUsageInput = UsageCommitRequest & { productCode?: string | undefined; accountId?: string | undefined };
export interface ReleaseUsageInput {
  productCode?: string | undefined; accountId?: string | undefined;
  reservationId: string;
  reason?: string | undefined;
}
