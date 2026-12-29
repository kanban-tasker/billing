import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { ProviderMappingController } from './ProviderMappingController.js';

@injectable()
export class ProviderMappingRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.ProviderMappingController) private readonly controller: ProviderMappingController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/provider-mappings', requireAdminRole(AdminRoles.providerManager, AdminRoles.admin), asyncHandler(this.controller.list));
    this.router.post('/provider-mappings', requireAdminRole(AdminRoles.providerManager), asyncHandler(this.controller.create));
    this.router.patch('/provider-mappings/:id', requireAdminRole(AdminRoles.providerManager), asyncHandler(this.controller.update));
  }
}
