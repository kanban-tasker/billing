import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { requireServiceScope } from '../../../service-auth/infrastructure/http/serviceAuthMiddleware.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { InternalController } from './InternalController.js';

@injectable()
export class InternalRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.InternalController) private readonly controller: InternalController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.get('/plans', requireServiceScope('billing.plans.read'), asyncHandler(this.controller.listPlans));
    this.router.get('/billing-status/:accountId', requireServiceScope('billing.status.read'), asyncHandler(this.controller.getStatus));
    this.router.get('/entitlements/:accountId', requireServiceScope('billing.entitlements.read'), asyncHandler(this.controller.getEntitlements));
    this.router.post('/checkout-session', requireServiceScope('billing.checkout.create'), asyncHandler(this.controller.createCheckout));
    this.router.post('/checkout-session/finalize', requireServiceScope('billing.checkout.create'), asyncHandler(this.controller.finalizeCheckout));
    this.router.post('/portal-session', requireServiceScope('billing.portal.create'), asyncHandler(this.controller.createPortal));
    this.router.patch('/accounts/:accountId/contact', requireServiceScope('billing.checkout.create'), asyncHandler(this.controller.updateAccountContact));
    this.router.post('/accounts/:accountId/deletion', requireServiceScope('billing.accounts.delete'), asyncHandler(this.controller.deleteAccount));
  }
}
