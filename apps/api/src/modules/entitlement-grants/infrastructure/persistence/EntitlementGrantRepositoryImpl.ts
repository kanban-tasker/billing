import type { EntitlementDto } from '@billing/types';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { toEntitlementGrant } from '../../../shared/mappers.js';
import type { PurchaseEntitlementGrantInput } from '../../application/EntitlementGrantDtos.js';
import type { EntitlementGrantRepository } from '../../domain/EntitlementGrantRepository.js';
import { EntitlementGrantDao } from './EntitlementGrantDao.js';

@injectable()
export class EntitlementGrantRepositoryImpl implements EntitlementGrantRepository {
  constructor(@inject(TYPES.EntitlementGrantDao) private readonly dao: EntitlementGrantDao) {}

  async listForAccount(productCode: string, billingAccountId: number): Promise<EntitlementDto[]> {
    return (await this.dao.listForAccount(productCode, billingAccountId)).map(toEntitlementGrant);
  }

  async listForExternalAccount(productCode: string, accountId: string): Promise<EntitlementDto[]> {
    return (await this.dao.listForExternalAccount(productCode, accountId)).map(toEntitlementGrant);
  }

  async replaceForPurchase(input: PurchaseEntitlementGrantInput): Promise<EntitlementDto[]> {
    return (await this.dao.replaceForPurchase(input)).map(toEntitlementGrant);
  }

  markForPurchase(input: { purchaseId: number; status: 'active' | 'revoked' | 'manual_review'; reason?: string | undefined }): Promise<void> {
    return this.dao.markForPurchase(input);
  }
}
