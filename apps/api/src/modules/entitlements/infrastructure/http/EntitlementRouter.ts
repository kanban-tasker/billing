import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { EntitlementController } from './EntitlementController.js';

@injectable()
export class EntitlementRouter {
  public readonly router = Router({ mergeParams: true });

  constructor(@inject(TYPES.EntitlementController) private readonly controller: EntitlementController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/:productCode/plans/:planCode/entitlements', requireAdminRole(AdminRoles.catalogManager, AdminRoles.admin), asyncHandler(this.controller.list));
    this.router.put('/:productCode/plans/:planCode/entitlements', requireAdminRole(AdminRoles.catalogManager), asyncHandler(this.controller.replace));
  }
}
