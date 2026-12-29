import { inject, injectable } from 'inversify';
import type { PlanRepository } from '../../domain/PlanRepository.js';
import type { PlanDto } from '@billing/types';
import { TYPES } from '../../../../di/types.js';
import { toPlan } from '../../../shared/mappers.js';
import { PlanDao } from './PlanDao.js';
import type { PlanCreateInput, PlanUpdateInput } from '../../application/PlanDtos.js';

@injectable()
export class PlanRepositoryImpl implements PlanRepository {
  constructor(@inject(TYPES.PlanDao) private readonly dao: PlanDao) {}

  async list(productCode: string): Promise<PlanDto[]> {
    return (await this.dao.list(productCode)).map(toPlan);
  }

  async listPublic(productCode: string): Promise<PlanDto[]> {
    return (await this.dao.listPublic(productCode)).map(toPlan);
  }

  async find(productCode: string, planCode: string): Promise<PlanDto | null> {
    const row = await this.dao.find(productCode, planCode);
    return row ? toPlan(row) : null;
  }

  create(productCode: string, input: PlanCreateInput): Promise<PlanDto> {
    return this.dao.create(productCode, input).then(toPlan);
  }

  async update(productCode: string, planCode: string, input: PlanUpdateInput): Promise<PlanDto | null> {
    const row = await this.dao.update(productCode, planCode, input);
    return row ? toPlan(row) : null;
  }
}
