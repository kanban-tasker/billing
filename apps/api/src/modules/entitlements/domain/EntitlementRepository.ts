import type { EntitlementDto } from '@billing/types';

export interface EntitlementRepository {
  list(productCode: string, planCode: string): Promise<EntitlementDto[]>;
  replace(productCode: string, planCode: string, entitlements: Record<string, unknown>): Promise<EntitlementDto[]>;
}
