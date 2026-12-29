import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { badRequest } from '../../../../http/errors.js';
import { requireServiceScope } from '../../../service-auth/infrastructure/http/serviceAuthMiddleware.js';
import { BillingMutationController, mutationKindSchema } from './BillingMutationController.js';

@injectable()
export class BillingMutationRouter {
  public readonly router = Router();
  constructor(@inject(TYPES.BillingMutationController) private readonly controller: BillingMutationController) {
    this.initializeRoutes();
  }
  private initializeRoutes(): void {
    const path = '/accounts/:accountId/mutations/:operationId/:kind';
    this.router.post(path, (req, res, next) => {
      const kind = mutationKindSchema.safeParse(req.params.kind);
      if (!kind.success) badRequest('Invalid mutation kind.');
      const scope = ['Reserve', 'Commit', 'Release'].includes(kind.data) ? 'billing.usage.write' : 'billing.checkout.create';
      return requireServiceScope(scope)(req, res, next);
    }, asyncHandler(this.controller.execute));
    this.router.post(`${path}/reconcile`, requireServiceScope('billing.accounts.delete'), asyncHandler(this.controller.reconcile));
  }
}
