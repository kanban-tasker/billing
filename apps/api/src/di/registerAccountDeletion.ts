import type { Container } from 'inversify';
import { TYPES } from './types.js';
import { AccountDeletionService } from '../modules/accounts/application/AccountDeletionService.js';
import { AccountDeletionLegacyAdmissionBridge } from '../modules/accounts/application/AccountDeletionLegacyAdmissionBridge.js';
import { AccountDeletionProviderService } from '../modules/accounts/application/AccountDeletionProviderService.js';
import { AccountDeletionRecoveryService } from '../modules/accounts/application/AccountDeletionRecoveryService.js';
import { AccountDeletionJobService } from '../modules/accounts/application/AccountDeletionJobService.js';
import { AccountDeletionDao } from '../modules/accounts/infrastructure/persistence/AccountDeletionDao.js';
import { AccountDeletionRepositoryImpl } from '../modules/accounts/infrastructure/persistence/AccountDeletionRepositoryImpl.js';
import { AccountDeletionSnapshotDao } from '../modules/accounts/infrastructure/persistence/AccountDeletionSnapshotDao.js';
import { AccountDeletionCleanupDao } from '../modules/accounts/infrastructure/persistence/AccountDeletionCleanupDao.js';
import { AccountDeletionStepDao } from '../modules/accounts/infrastructure/persistence/AccountDeletionStepDao.js';
import { AccountDeletionStepRepositoryImpl } from '../modules/accounts/infrastructure/persistence/AccountDeletionStepRepositoryImpl.js';
import { AccountDeletionProgressRepositoryImpl } from '../modules/accounts/infrastructure/persistence/AccountDeletionProgressRepositoryImpl.js';
import { AccountDeletionQueueDao } from '../modules/accounts/infrastructure/persistence/AccountDeletionQueueDao.js';
import { AccountDeletionInternalController } from '../modules/accounts/infrastructure/http/AccountDeletionInternalController.js';
import { AccountDeletionInternalRouter } from '../modules/accounts/infrastructure/http/AccountDeletionInternalRouter.js';

/** Composition only: the account module owns every deletion transition. */
export function registerAccountDeletion(container: Container): void {
  container.bind(TYPES.AccountDeletionDao).to(AccountDeletionDao);
  container.bind(TYPES.AccountDeletionRepository).to(AccountDeletionRepositoryImpl);
  container.bind(TYPES.AccountDeletionSnapshotDao).to(AccountDeletionSnapshotDao);
  container.bind(TYPES.AccountDeletionCleanupDao).to(AccountDeletionCleanupDao);
  container.bind(TYPES.AccountDeletionStepDao).to(AccountDeletionStepDao);
  container.bind(TYPES.AccountDeletionStepRepository).to(AccountDeletionStepRepositoryImpl);
  container.bind(TYPES.AccountDeletionProgressRepository).to(AccountDeletionProgressRepositoryImpl);
  container.bind(TYPES.AccountDeletionQueueRecovery).to(AccountDeletionQueueDao);

  container.bind(TYPES.AccountDeletionProviderService).to(AccountDeletionProviderService);
  container.bind(TYPES.AccountDeletionService).to(AccountDeletionService);

  container.bind(TYPES.AccountDeletionLegacyAdmissionBridge).toDynamicValue(context => new AccountDeletionLegacyAdmissionBridge(
    new AccountDeletionRepositoryImpl(context.get(TYPES.AccountDeletionDao)),
    context.get(TYPES.AccountDeletionService)
  ));

  container.bind(TYPES.AccountDeletionRecoveryService).toDynamicValue(context => new AccountDeletionRecoveryService(
    context.get(TYPES.AccountDeletionRepository),
    context.get(TYPES.AccountDeletionProgressRepository),
    context.get(TYPES.AccountDeletionStepRepository),
    context.get(TYPES.AccountDeletionProviderService),
    context.get(TYPES.WorkLeaseOptions)
  )).inSingletonScope();

  container.bind(TYPES.AccountDeletionJobService).toDynamicValue(context => new AccountDeletionJobService(
    context.get(TYPES.AccountDeletionRepository),
    context.get(TYPES.AccountDeletionRecoveryService),
    context.get(TYPES.AccountDeletionQueueRecovery)
  )).inSingletonScope();

  container.bind(TYPES.AccountDeletionInternalController).to(AccountDeletionInternalController);
  container.bind(TYPES.AccountDeletionInternalRouter).to(AccountDeletionInternalRouter);
}
