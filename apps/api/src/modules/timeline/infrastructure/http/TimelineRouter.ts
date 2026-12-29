import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { TimelineController } from './TimelineController.js';

@injectable()
export class TimelineRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.TimelineController) private readonly controller: TimelineController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/timeline', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
    this.router.get('/accounts/:id/timeline', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.listForAccount));
  }
}
