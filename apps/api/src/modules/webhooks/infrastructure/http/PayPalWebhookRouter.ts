import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { PayPalWebhookController } from './PayPalWebhookController.js';

@injectable()
export class PayPalWebhookRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.PayPalWebhookController) private readonly controller: PayPalWebhookController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.post('/webhook', asyncHandler(this.controller.receive));
  }
}
