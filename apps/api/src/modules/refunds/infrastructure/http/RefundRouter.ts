import { Router } from 'express';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { RefundController } from './RefundController.js';

@injectable()
export class RefundRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.RefundController) private readonly controller: RefundController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/refunds', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
    this.router.post('/purchases/:id/refund', requireAdminRole(AdminRoles.providerManager), asyncHandler(this.controller.refundPurchase));
  }
}
