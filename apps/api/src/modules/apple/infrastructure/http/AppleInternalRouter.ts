import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { requireServiceScope } from '../../../service-auth/infrastructure/http/serviceAuthMiddleware.js';
import { AppleInternalController } from './AppleInternalController.js';

@injectable()
export class AppleInternalRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.AppleInternalController) private readonly controller: AppleInternalController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.post('/purchase-context', requireServiceScope('billing.checkout.create'), asyncHandler(this.controller.getPurchaseContext));
    this.router.post('/transactions/resolve', requireServiceScope('billing.checkout.create'), asyncHandler(this.controller.resolveTransaction));
    this.router.post('/transactions/verify', requireServiceScope('billing.checkout.create'), asyncHandler(this.controller.verifyTransaction));
  }
}
