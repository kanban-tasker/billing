import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { SubscriptionController } from './SubscriptionController.js';

@injectable()
export class SubscriptionRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.SubscriptionController) private readonly controller: SubscriptionController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/subscriptions', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
  }
}
