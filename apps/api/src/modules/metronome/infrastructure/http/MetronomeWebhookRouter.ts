import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { MetronomeWebhookController } from './MetronomeWebhookController.js';

@injectable()
export class MetronomeWebhookRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.MetronomeWebhookController) private readonly controller: MetronomeWebhookController) {
    this.router.post('/webhook', asyncHandler(this.controller.handle));
  }
}
