import type { ServiceClientDto } from '@billing/types';
import type { ServiceClientCreateInput, ServiceClientUpdateInput } from '../application/ServiceClientDtos.js';

export interface ServiceClientRepository {
  list(): Promise<ServiceClientDto[]>;
  findRowByClientId(clientId: string): Promise<Record<string, unknown> | undefined>;
  findById(id: string | number): Promise<ServiceClientDto | null>;
  create(input: ServiceClientCreateInput, secretHash: string): Promise<{ dto: ServiceClientDto; row: Record<string, unknown> }>;
  rotateSecret(id: string | number, secretHash: string): Promise<{ dto: ServiceClientDto; row: Record<string, unknown> } | null>;
  update(id: string | number, input: ServiceClientUpdateInput): Promise<{ dto: ServiceClientDto; row: Record<string, unknown> } | null>;
}
