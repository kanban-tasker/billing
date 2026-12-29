import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { ReconciliationController } from './ReconciliationController.js';

@injectable()
export class ReconciliationRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.ReconciliationController) private readonly controller: ReconciliationController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/reconciliation-runs', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
    this.router.post('/reconciliation-runs', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.create));
    this.router.get('/reconciliation-runs/:id', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.items));
  }
}
