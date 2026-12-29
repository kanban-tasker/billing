import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { requireServiceScope } from '../../../service-auth/infrastructure/http/serviceAuthMiddleware.js';
import { AccountDeletionInternalController } from './AccountDeletionInternalController.js';

/** Durable service-authenticated deletion. Legacy calls join this same accepted operation. */
@injectable()
export class AccountDeletionInternalRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.AccountDeletionInternalController) private readonly controller: AccountDeletionInternalController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    const path = '/accounts/:accountId/deletions/:operationId';

    this.router.post(path, requireServiceScope('billing.accounts.delete'), asyncHandler(this.controller.accept));
    this.router.get(path, requireServiceScope('billing.accounts.delete'), asyncHandler(this.controller.status));
    this.router.post(`${path}/confirm`, requireServiceScope('billing.accounts.delete'), asyncHandler(this.controller.confirm));
  }
}
