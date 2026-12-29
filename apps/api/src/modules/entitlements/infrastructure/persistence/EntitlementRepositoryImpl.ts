import { inject, injectable } from 'inversify';
import type { EntitlementRepository } from '../../domain/EntitlementRepository.js';
import type { EntitlementDto } from '@billing/types';
import { TYPES } from '../../../../di/types.js';
import { toEntitlement } from '../../../shared/mappers.js';
import { EntitlementDao } from './EntitlementDao.js';

@injectable()
export class EntitlementRepositoryImpl implements EntitlementRepository {
  constructor(@inject(TYPES.EntitlementDao) private readonly dao: EntitlementDao) {}

  async list(productCode: string, planCode: string): Promise<EntitlementDto[]> {
    return (await this.dao.list(productCode, planCode)).map(toEntitlement);
  }

  async replace(productCode: string, planCode: string, entitlements: Record<string, unknown>): Promise<EntitlementDto[]> {
    return (await this.dao.replace(productCode, planCode, entitlements)).map(toEntitlement);
  }
}
