import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import type {
  ClaimedProviderOperation,
  ProviderOperation,
  ProviderOperationAcquisition,
  ProviderOperationInput,
  ProviderOperationRepository
} from '../../domain/ProviderOperationRepository.js';
import { ProviderOperationDao } from './ProviderOperationDao.js';

@injectable()
export class ProviderOperationRepositoryImpl implements ProviderOperationRepository {
  constructor(@inject(TYPES.ProviderOperationDao) private readonly dao: ProviderOperationDao) {}

  async find(id: string): Promise<ProviderOperation | null> {
    const row = await this.dao.find(id);
    return row ? mapOperation(row) : null;
  }

  async acquire(input: ProviderOperationInput, owner: string): Promise<ProviderOperationAcquisition> {
    const acquired = await this.dao.acquire(input, owner);
    if (!('row' in acquired)) return acquired;
    const operation = mapOperation(acquired.row);
    if (acquired.status === 'succeeded') return { status: 'succeeded', operation };
    return {
      status: 'claimed',
      operation: {
        ...operation,
        claim: {
          token: String(acquired.row.claim_token),
          owner: String(acquired.row.locked_by),
          expiresAt: new Date(acquired.row.locked_until as Date | number | string)
        }
      }
    };
  }

  renew(operation: ClaimedProviderOperation): Promise<boolean> {
    return this.dao.renew(operation);
  }

  succeed(operation: ClaimedProviderOperation, result: unknown): Promise<boolean> {
    return this.dao.succeed(operation, result);
  }

  uncertain(operation: ClaimedProviderOperation): Promise<boolean> {
    return this.dao.uncertain(operation);
  }
}

function mapOperation(row: Record<string, unknown>): ProviderOperation {
  return {
    id: String(row.operation_id),
    providerKey: String(row.provider_key),
    input: JSON.parse(String(row.input_json)) as ProviderOperationInput,
    result: row.result_json ? (JSON.parse(String(row.result_json)) as unknown) : null
  };
}
