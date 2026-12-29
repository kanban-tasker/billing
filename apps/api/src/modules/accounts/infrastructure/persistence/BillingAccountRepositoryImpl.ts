import { inject, injectable } from 'inversify';
import type { BillingAccountListFilters, BillingAccountRepository } from '../../domain/BillingAccountRepository.js';
import type { BillingAccountDto } from '@billing/types';
import { TYPES } from '../../../../di/types.js';
import { toAccount } from '../../../shared/mappers.js';
import { AccountDao } from './AccountDao.js';
import type { AccountUpsertInput } from '../../application/AccountDtos.js';

@injectable()
export class BillingAccountRepositoryImpl implements BillingAccountRepository {
  constructor(@inject(TYPES.AccountDao) private readonly dao: AccountDao) {}

  async listRecent(filters?: BillingAccountListFilters): Promise<BillingAccountDto[]> {
    return (await this.dao.listRecent(filters)).map(toAccount);
  }

  findRow(productCode: string, accountId: string): Promise<Record<string, unknown> | undefined> {
    return this.dao.find(productCode, accountId);
  }

  findById(id: number): Promise<Record<string, unknown> | undefined> {
    return this.dao.findById(id);
  }

  upsert(input: AccountUpsertInput): Promise<Record<string, unknown>> {
    return this.dao.upsert(input);
  }
}
