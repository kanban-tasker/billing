import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { ServiceIdentityController } from './ServiceIdentityController.js';

@injectable()
export class ServiceIdentityRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.ServiceIdentityController) private readonly controller: ServiceIdentityController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/service-identities', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
    this.router.post('/service-identities', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.create));
    this.router.patch('/service-identities/:id', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.update));
  }
}
