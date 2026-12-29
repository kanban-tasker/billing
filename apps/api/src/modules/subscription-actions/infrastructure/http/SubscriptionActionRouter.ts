import { Router } from 'express';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { SubscriptionActionController } from './SubscriptionActionController.js';

@injectable()
export class SubscriptionActionRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.SubscriptionActionController) private readonly controller: SubscriptionActionController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.post('/subscriptions/:id/cancel', requireAdminRole(AdminRoles.providerManager), asyncHandler(this.controller.cancel));
    this.router.post('/subscriptions/:id/resume', requireAdminRole(AdminRoles.providerManager), asyncHandler(this.controller.resume));
    this.router.post('/subscriptions/:id/change-plan', requireAdminRole(AdminRoles.providerManager), asyncHandler(this.controller.changePlan));
  }
}
