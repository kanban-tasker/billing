import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { StripeWebhookController } from './StripeWebhookController.js';

@injectable()
export class StripeWebhookRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.StripeWebhookController) private readonly controller: StripeWebhookController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.post('/webhook', asyncHandler(this.controller.receive));
  }
}
