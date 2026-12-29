import { inject, injectable } from 'inversify';
import type { ServiceIdentityRepository } from '../../domain/ServiceIdentityRepository.js';
import type { ServiceIdentityDto } from '@billing/types';
import { TYPES } from '../../../../di/types.js';
import { parseJson } from '../../../../db/knex.js';
import { toServiceIdentity } from '../../../shared/mappers.js';
import { ServiceIdentityDao } from './ServiceIdentityDao.js';
import type { ServiceIdentityCreateInput, ServiceIdentityUpdateInput } from '../../application/ServiceIdentityDtos.js';

@injectable()
export class ServiceIdentityRepositoryImpl implements ServiceIdentityRepository {
  constructor(@inject(TYPES.ServiceIdentityDao) private readonly dao: ServiceIdentityDao) {}

  async list(): Promise<ServiceIdentityDto[]> {
    return (await this.dao.list()).map(toServiceIdentity);
  }

  findEnabledEntraByClientId(clientId: string): Promise<Record<string, unknown> | undefined> {
    return this.dao.findEnabledEntraByClientId(clientId);
  }

  getAllowedScopes(row: Record<string, unknown>): string[] {
    return parseJson<string[]>(row.allowed_scopes_json, []);
  }

  async findById(id: string | number): Promise<ServiceIdentityDto | null> {
    const row = await this.dao.findById(id);
    return row ? toServiceIdentity(row) : null;
  }

  create(input: ServiceIdentityCreateInput): Promise<ServiceIdentityDto> {
    return this.dao.create(input).then(toServiceIdentity);
  }

  async update(id: string | number, input: ServiceIdentityUpdateInput): Promise<ServiceIdentityDto | null> {
    const row = await this.dao.update(id, input);
    return row ? toServiceIdentity(row) : null;
  }
}
