import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { JobController } from './JobController.js';

@injectable()
export class JobRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.JobController) private readonly controller: JobController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/jobs', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
  }
}
