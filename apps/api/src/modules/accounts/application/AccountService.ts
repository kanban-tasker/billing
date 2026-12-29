import { inject, injectable } from 'inversify';
import type { BillingAccountDto } from '@billing/types';
import { TYPES } from '../../../di/types.js';
import type { BillingAccountListFilters, BillingAccountRepository } from '../domain/BillingAccountRepository.js';

@injectable()
export class AccountService {
  constructor(@inject(TYPES.AccountRepository) private readonly accounts: BillingAccountRepository) {}

  listRecent(filters?: BillingAccountListFilters): Promise<BillingAccountDto[]> {
    return this.accounts.listRecent(filters);
  }
}
