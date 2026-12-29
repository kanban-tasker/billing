import { Router } from 'express';
import { inject, injectable } from 'inversify';
import { TYPES } from '../di/types.js';
import { asyncHandler } from '../http/asyncHandler.js';
import { configService } from '../config.js';
import { AdminRoles, requireAdminRole } from '../modules/admin-auth/infrastructure/http/adminAuthMiddleware.js';
import { RuntimeReadiness } from './RuntimeReadiness.js';

@injectable()
export class RuntimeRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.RuntimeReadiness) private readonly readiness: RuntimeReadiness) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get(
      '/ready',
      asyncHandler(async (_req, res) => {
        const ready = await this.readiness.check();
        res.setHeader('Cache-Control', 'no-store');
        res.status(ready ? 200 : 503).json({ status: ready ? 'ok' : 'unavailable' });
      })
    );
    this.router.get('/admin/runtime', requireAdminRole(AdminRoles.admin), (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ...this.readiness.snapshot(),
        topology: configService.getString('runtime.topology'),
        role: configService.getBoolean('jobs.queue.workerEnabled') ? 'api-worker' : 'api'
      });
    });
  }
}
