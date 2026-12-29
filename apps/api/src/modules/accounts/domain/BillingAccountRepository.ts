import type { BillingAccountDto } from '@billing/types';
import type { AccountUpsertInput } from '../application/AccountDtos.js';

export interface BillingAccountListFilters {
  productCode?: string | undefined;
  search?: string | undefined;
}

export interface BillingAccountRepository {
  listRecent(filters?: BillingAccountListFilters): Promise<BillingAccountDto[]>;
  findRow(productCode: string, accountId: string): Promise<Record<string, unknown> | undefined>;
  findById(id: number): Promise<Record<string, unknown> | undefined>;
  upsert(input: AccountUpsertInput): Promise<Record<string, unknown>>;
}
