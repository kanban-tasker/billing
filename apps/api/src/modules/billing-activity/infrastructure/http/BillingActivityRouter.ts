import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { BillingActivityController } from './BillingActivityController.js';

@injectable()
export class BillingActivityRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.BillingActivityController) private readonly controller: BillingActivityController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/billing-activity', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
    this.router.post('/billing-activity/backfill', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.backfill));
    this.router.get('/accounts/:id/billing-activity', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.listForAccount));
  }
}
