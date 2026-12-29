import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { ProductEventController } from './ProductEventController.js';

@injectable()
export class ProductEventRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.ProductEventController) private readonly controller: ProductEventController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/product-events', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.listEvents));
    this.router.get('/product-events/:id/deliveries', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.listDeliveriesForEvent));
    this.router.get('/product-event-deliveries', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.listDeliveries));
  }
}
