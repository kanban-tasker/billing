import type { Container } from 'inversify';
import { TYPES } from './types.js';
import { BillingMutationDao } from '../modules/mutations/infrastructure/persistence/BillingMutationDao.js';
import { BillingMutationRepositoryImpl } from '../modules/mutations/infrastructure/persistence/BillingMutationRepositoryImpl.js';
import { BillingMutationService } from '../modules/mutations/application/BillingMutationService.js';
import { BillingMutationCommandAdapter } from '../modules/mutations/infrastructure/http/BillingMutationCommandAdapter.js';
import { BillingMutationController } from '../modules/mutations/infrastructure/http/BillingMutationController.js';
import { BillingMutationRouter } from '../modules/mutations/infrastructure/http/BillingMutationRouter.js';
export function registerBillingMutations(container: Container): void {
  container.bind(TYPES.BillingMutationDao).to(BillingMutationDao);
  container.bind(TYPES.BillingMutationRepository).to(BillingMutationRepositoryImpl);
  container.bind(TYPES.BillingMutationService).to(BillingMutationService);
  container.bind(TYPES.BillingMutationCommandAdapter).to(BillingMutationCommandAdapter);
  container.bind(TYPES.BillingMutationController).to(BillingMutationController);
  container.bind(TYPES.BillingMutationRouter).to(BillingMutationRouter);
}
