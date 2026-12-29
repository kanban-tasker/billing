import type { ServiceIdentityDto } from '@billing/types';
import type { ServiceIdentityCreateInput, ServiceIdentityUpdateInput } from '../application/ServiceIdentityDtos.js';

export interface ServiceIdentityRepository {
  list(): Promise<ServiceIdentityDto[]>;
  findEnabledEntraByClientId(clientId: string): Promise<Record<string, unknown> | undefined>;
  getAllowedScopes(row: Record<string, unknown>): string[];
  findById(id: string | number): Promise<ServiceIdentityDto | null>;
  create(input: ServiceIdentityCreateInput): Promise<ServiceIdentityDto>;
  update(id: string | number, input: ServiceIdentityUpdateInput): Promise<ServiceIdentityDto | null>;
}
