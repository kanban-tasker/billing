import { Router } from 'express';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { DisputeController } from './DisputeController.js';

@injectable()
export class DisputeRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.DisputeController) private readonly controller: DisputeController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/disputes', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
  }
}
