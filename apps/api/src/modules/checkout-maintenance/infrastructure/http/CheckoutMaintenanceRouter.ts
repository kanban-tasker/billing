import { Router } from 'express';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { CheckoutMaintenanceController } from './CheckoutMaintenanceController.js';

@injectable()
export class CheckoutMaintenanceRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.CheckoutMaintenanceController) private readonly controller: CheckoutMaintenanceController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/checkout-sessions', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
    this.router.post('/checkout-sessions/mark-expired', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.markExpired));
  }
}
