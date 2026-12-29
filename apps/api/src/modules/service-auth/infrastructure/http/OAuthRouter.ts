import { inject, injectable } from 'inversify';
import { Router } from 'express';
import { TYPES } from '../../../../di/types.js';
import { asyncHandler } from '../../../../http/asyncHandler.js';
import { OAuthController } from './OAuthController.js';

@injectable()
export class OAuthRouter {
  public readonly router = Router();

  constructor(@inject(TYPES.OAuthController) private readonly controller: OAuthController) {
    this.initializeRoutes();
  }

  private initializeRoutes(): void {
    this.router.post('/token', asyncHandler(this.controller.token));
  }
}
