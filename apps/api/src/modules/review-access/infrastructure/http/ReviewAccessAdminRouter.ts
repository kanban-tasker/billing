import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { ReviewAccessAdminController } from './ReviewAccessAdminController.js';

@injectable()
export class ReviewAccessAdminRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.ReviewAccessAdminController) private readonly controller: ReviewAccessAdminController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    const requireAdmin = requireAdminRole(AdminRoles.admin);
    this.router.get('/products/:productCode/review-access/account', requireAdmin, asyncHandler(this.controller.resolveAccount));
    this.router.get('/products/:productCode/review-access/inspect', requireAdmin, asyncHandler(this.controller.inspect));
    this.router.get('/products/:productCode/plan-access-grants', requireAdmin, asyncHandler(this.controller.listGrants));
    this.router.post('/products/:productCode/plan-access-grants', requireAdmin, asyncHandler(this.controller.createGrant));
    this.router.post('/products/:productCode/plan-access-grants/:id/revoke', requireAdmin, asyncHandler(this.controller.revokeGrant));
    this.router.get('/products/:productCode/test-purchase-authorizations', requireAdmin, asyncHandler(this.controller.listAuthorizations));
    this.router.post('/products/:productCode/test-purchase-authorizations', requireAdmin, asyncHandler(this.controller.createAuthorization));
    this.router.post('/products/:productCode/test-purchase-authorizations/:id/revoke', requireAdmin, asyncHandler(this.controller.revokeAuthorization));
  }
}
