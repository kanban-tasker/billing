import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AccountController } from './AccountController.js';

@injectable()
export class AccountRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.AccountController) private readonly controller: AccountController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/accounts', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
  }
}
