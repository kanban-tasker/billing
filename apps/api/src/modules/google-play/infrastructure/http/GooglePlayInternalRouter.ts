import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { requireServiceScope } from '../../../service-auth/infrastructure/http/serviceAuthMiddleware.js';
import { GooglePlayInternalController } from './GooglePlayInternalController.js';

@injectable()
export class GooglePlayInternalRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.GooglePlayInternalController) private readonly controller: GooglePlayInternalController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    const scope = requireServiceScope('billing.checkout.create');
    this.router.get('/catalog', scope, asyncHandler(this.controller.catalog));
    this.router.post('/purchase-context', scope, asyncHandler(this.controller.purchaseContext));
    this.router.post('/purchases/verify', scope, asyncHandler(this.controller.verifyPurchase));
  }
}
