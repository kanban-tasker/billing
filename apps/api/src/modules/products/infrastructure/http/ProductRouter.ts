import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { ProductController } from './ProductController.js';

@injectable()
export class ProductRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.ProductController) private readonly controller: ProductController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/', requireAdminRole(AdminRoles.catalogManager, AdminRoles.admin), asyncHandler(this.controller.list));
    this.router.post('/', requireAdminRole(AdminRoles.catalogManager), asyncHandler(this.controller.create));
    this.router.patch('/:productCode', requireAdminRole(AdminRoles.catalogManager), asyncHandler(this.controller.update));
  }
}
