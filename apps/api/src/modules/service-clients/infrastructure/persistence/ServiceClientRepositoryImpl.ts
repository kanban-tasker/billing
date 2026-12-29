import { inject, injectable } from 'inversify';
import type { ServiceClientRepository } from '../../domain/ServiceClientRepository.js';
import type { ServiceClientDto } from '@billing/types';
import { TYPES } from '../../../../di/types.js';
import { toServiceClient } from '../../../shared/mappers.js';
import { ServiceClientDao } from './ServiceClientDao.js';
import type { ServiceClientCreateInput, ServiceClientUpdateInput } from '../../application/ServiceClientDtos.js';

@injectable()
export class ServiceClientRepositoryImpl implements ServiceClientRepository {
  constructor(@inject(TYPES.ServiceClientDao) private readonly dao: ServiceClientDao) {}

  async list(): Promise<ServiceClientDto[]> {
    return (await this.dao.list()).map(toServiceClient);
  }

  findRowByClientId(clientId: string): Promise<Record<string, unknown> | undefined> {
    return this.dao.findByClientId(clientId);
  }

  async findById(id: string | number): Promise<ServiceClientDto | null> {
    const row = await this.dao.findById(id);
    return row ? toServiceClient(row) : null;
  }

  async create(input: ServiceClientCreateInput, secretHash: string): Promise<{ dto: ServiceClientDto; row: Record<string, unknown> }> {
    const row = await this.dao.create(input, secretHash);
    return { dto: toServiceClient(row), row };
  }

  async rotateSecret(id: string | number, secretHash: string): Promise<{ dto: ServiceClientDto; row: Record<string, unknown> } | null> {
    const row = await this.dao.rotateSecret(id, secretHash);
    return row ? { dto: toServiceClient(row), row } : null;
  }

  async update(id: string | number, input: ServiceClientUpdateInput): Promise<{ dto: ServiceClientDto; row: Record<string, unknown> } | null> {
    const row = await this.dao.update(id, input);
    return row ? { dto: toServiceClient(row), row } : null;
  }
}
