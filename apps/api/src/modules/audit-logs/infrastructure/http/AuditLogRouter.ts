import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { AdminRoles, requireAdminRole } from '../../../admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AuditLogController } from './AuditLogController.js';

@injectable()
export class AuditLogRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.AuditLogController) private readonly controller: AuditLogController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/audit-logs', requireAdminRole(AdminRoles.admin), asyncHandler(this.controller.list));
  }
}
