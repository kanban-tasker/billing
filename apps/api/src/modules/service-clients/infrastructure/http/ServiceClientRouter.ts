import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { ServiceClientController } from './ServiceClientController.js';

@injectable()
export class ServiceClientRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.ServiceClientController) private readonly controller: ServiceClientController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/service-clients', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
    this.router.post('/service-clients', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.create));
    this.router.post('/service-clients/:id/rotate-secret', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.rotateSecret));
    this.router.patch('/service-clients/:id', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.update));
  }
}
