import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { AppleAdminController } from './AppleAdminController.js';

@injectable()
export class AppleAdminRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.AppleAdminController) private readonly controller: AppleAdminController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.post('/apple/subscription-recovery/approve', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.approveRecovery));
    this.router.post('/apple/test-notification', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.requestTestNotification));
    this.router.get('/apple/test-notifications/:token', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.getTestNotificationStatus));
  }
}
