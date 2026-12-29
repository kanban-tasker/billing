import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { AppleWebhookController } from './AppleWebhookController.js';

@injectable()
export class AppleWebhookRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.AppleWebhookController) private readonly controller: AppleWebhookController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.post('/webhook', asyncHandler(this.controller.receive));
  }
}
