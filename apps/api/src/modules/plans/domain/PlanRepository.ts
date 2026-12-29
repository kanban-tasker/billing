import type { PlanDto } from '@billing/types';
import type { PlanCreateInput, PlanUpdateInput } from '../application/PlanDtos.js';

export interface PlanRepository {
  list(productCode: string): Promise<PlanDto[]>;
  listPublic(productCode: string): Promise<PlanDto[]>;
  find(productCode: string, planCode: string): Promise<PlanDto | null>;
  create(productCode: string, input: PlanCreateInput): Promise<PlanDto>;
  update(productCode: string, planCode: string, input: PlanUpdateInput): Promise<PlanDto | null>;
}
