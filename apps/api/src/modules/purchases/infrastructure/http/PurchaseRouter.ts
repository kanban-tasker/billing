import { Router } from 'express';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { PurchaseController } from './PurchaseController.js';

@injectable()
export class PurchaseRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.PurchaseController) private readonly controller: PurchaseController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/purchases', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
  }
}
