import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { requireServiceScope } from '../../../service-auth/infrastructure/http/serviceAuthMiddleware.js';
import { UsageInternalController } from './UsageInternalController.js';

@injectable()
export class UsageInternalRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.UsageInternalController) private readonly controller: UsageInternalController) {
    this.router.post('/quote', requireServiceScope('billing.usage.read'), asyncHandler(this.controller.quote));
    this.router.post('/reserve', requireServiceScope('billing.usage.write'), asyncHandler(this.controller.reserve));
    this.router.post('/commit', requireServiceScope('billing.usage.write'), asyncHandler(this.controller.commit));
    this.router.post('/release', requireServiceScope('billing.usage.write'), asyncHandler(this.controller.release));
    this.router.get('/summary/:accountId', requireServiceScope('billing.usage.read'), asyncHandler(this.controller.summary));
  }
}
