import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { ProviderEventController } from './ProviderEventController.js';

@injectable()
export class ProviderEventRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.ProviderEventController) private readonly controller: ProviderEventController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/webhook-events', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
    this.router.post('/webhook-events/reprocess-failed', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.reprocessFailed));
    this.router.get('/webhook-events/:id/attempts', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.attempts));
    this.router.post('/webhook-events/:id/reprocess', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.reprocess));
  }
}
