import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { GooglePlayRtdnController } from './GooglePlayRtdnController.js';

@injectable()
export class GooglePlayRtdnRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.GooglePlayRtdnController) private readonly controller: GooglePlayRtdnController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.post('/rtdn', asyncHandler(this.controller.receive));
  }
}
