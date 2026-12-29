import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import type { ProviderOperationEnvironments } from '../../../providers/domain/ProviderOperationRepository.js';
import type { AccountDeletionClaim } from '../../domain/AccountDeletionRepository.js';
import type { AccountDeletionProgressRepository } from '../../domain/AccountDeletionProgressRepository.js';
import { AccountDeletionSnapshotDao } from './AccountDeletionSnapshotDao.js';
import { AccountDeletionCleanupDao } from './AccountDeletionCleanupDao.js';

@injectable()
export class AccountDeletionProgressRepositoryImpl implements AccountDeletionProgressRepository {
  constructor(
    @inject(TYPES.AccountDeletionSnapshotDao) private readonly snapshots: AccountDeletionSnapshotDao,
    @inject(TYPES.AccountDeletionCleanupDao) private readonly cleanupSteps: AccountDeletionCleanupDao,
    @inject(TYPES.ProviderOperationEnvironments) private readonly environments: ProviderOperationEnvironments
  ) {}

  snapshot(claim: AccountDeletionClaim) {
    return this.snapshots.advance(claim, this.environments);
  }

  cleanup(claim: AccountDeletionClaim) {
    return this.cleanupSteps.advance(claim);
  }
}
