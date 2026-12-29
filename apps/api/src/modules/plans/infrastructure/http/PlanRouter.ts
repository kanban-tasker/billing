import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { PlanController } from './PlanController.js';

@injectable()
export class PlanRouter {
  public readonly router = Router({ mergeParams: true });

  constructor(@inject(TYPES.PlanController) private readonly controller: PlanController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/:productCode/plans', requireAdminRole(AdminRoles.catalogManager, AdminRoles.admin), asyncHandler(this.controller.list));
    this.router.post('/:productCode/plans', requireAdminRole(AdminRoles.catalogManager), asyncHandler(this.controller.create));
    this.router.patch('/:productCode/plans/:planCode', requireAdminRole(AdminRoles.catalogManager), asyncHandler(this.controller.update));
  }
}
