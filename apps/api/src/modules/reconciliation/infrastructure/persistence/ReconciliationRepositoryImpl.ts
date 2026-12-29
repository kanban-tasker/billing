import type { ReconciliationItemDto, ReconciliationRunDto } from '@billing/types';
import { inject, injectable } from 'inversify';
import { parseJson } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import { toIso } from '../../../shared/mappers.js';
import type { ReconciliationCompletionInput, ReconciliationRepository } from '../../domain/ReconciliationRepository.js';
import { ReconciliationDao } from './ReconciliationDao.js';
import { publicRunMetadata } from './RunMetadata.js';

function toRun(row: any): ReconciliationRunDto {
  return {
    id: row.id,
    provider: row.provider,
    status: row.status,
    repair: Boolean(row.repair),
    startedAt: toIso(row.started_at),
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
    checkedCount: Number(row.checked_count ?? 0),
    driftCount: Number(row.drift_count ?? 0),
    repairedCount: Number(row.repaired_count ?? 0),
    errorMessage: row.error_message ?? null,
    metadata: publicRunMetadata(row.metadata_json)
  };
}

function toItem(row: any): ReconciliationItemDto {
  return {
    id: row.id,
    runId: row.run_id,
    provider: row.provider,
    resourceType: row.resource_type,
    providerResourceId: row.provider_resource_id,
    localResourceId: row.local_resource_id,
    driftType: row.drift_type,
    actionTaken: row.action_taken,
    before: parseJson(row.before_json, null),
    after: parseJson(row.after_json, null),
    createdAt: toIso(row.created_at)
  };
}

@injectable()
export class ReconciliationRepositoryImpl implements ReconciliationRepository {
  constructor(@inject(TYPES.ReconciliationDao) private readonly dao: ReconciliationDao) {}

  async createRun(input: { provider: string; repair: boolean }): Promise<ReconciliationRunDto> {
    return toRun(await this.dao.createRun(input));
  }

  async addItem(input: Parameters<ReconciliationRepository['addItem']>[0]): Promise<ReconciliationItemDto> {
    return toItem(await this.dao.addItem(input));
  }

  async completeRun(id: number, input: ReconciliationCompletionInput): Promise<ReconciliationRunDto> {
    return toRun(await this.dao.completeRun(id, input));
  }

  async failRun(id: number, error: unknown): Promise<ReconciliationRunDto> {
    return toRun(await this.dao.failRun(id, error));
  }

  async listRuns(): Promise<ReconciliationRunDto[]> {
    return (await this.dao.listRuns()).map(toRun);
  }

  async listItems(runId: number): Promise<ReconciliationItemDto[]> {
    return (await this.dao.listItems(runId)).map(toItem);
  }

  localExists(provider: string, resourceType: string, providerResourceId: string): Promise<string | null> {
    return this.dao.localExists(provider, resourceType, providerResourceId);
  }
}
