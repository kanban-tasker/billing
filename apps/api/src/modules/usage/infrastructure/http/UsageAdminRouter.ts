import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { UsageAdminController } from './UsageAdminController.js';

@injectable()
export class UsageAdminRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.UsageAdminController) private readonly controller: UsageAdminController) {
    this.router.get('/usage/meters', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.listMeters));
    this.router.post('/usage/meters', requireAdminRole(AdminRoles.catalogManager), asyncHandler(this.controller.upsertMeter));
    this.router.get('/usage/grants', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.listGrants));
    this.router.post('/accounts/:accountId/usage/grants', requireAdminRole(AdminRoles.providerManager), asyncHandler(this.controller.grantToAccount));
    this.router.get('/accounts/:accountId/usage-summary', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.accountSummary));
    this.router.get('/usage/events', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.listEvents));
    this.router.get('/usage/outbox', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.listOutbox));
    this.router.post('/usage/outbox/:id/retry', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.retryOutbox));
  }
}
