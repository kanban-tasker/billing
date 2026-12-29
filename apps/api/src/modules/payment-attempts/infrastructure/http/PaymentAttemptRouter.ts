import { Router } from 'express';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { PaymentAttemptController } from './PaymentAttemptController.js';

@injectable()
export class PaymentAttemptRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.PaymentAttemptController) private readonly controller: PaymentAttemptController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/payment-attempts', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
  }
}
