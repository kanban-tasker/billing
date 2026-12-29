import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import { TYPES } from '../../../../di/types.js';
import { badRequest, serviceUnavailable } from '../../../../http/errors.js';
import type { ServiceRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { googlePlayPurchaseContextSchema, googlePlayPurchaseVerifySchema } from '../../../internal/infrastructure/http/internal.schema.js';
import { GooglePlayPurchaseService } from '../../application/GooglePlayPurchaseService.js';
import { GooglePlayPublisherError } from '../../domain/GooglePlayPublisher.js';

@injectable()
export class GooglePlayInternalController {
  constructor(@inject(TYPES.GooglePlayPurchaseService) private readonly googlePlay: GooglePlayPurchaseService) {}

  catalog = async (req: ServiceRequest, res: Response): Promise<void> => {
    res.json(await this.googlePlay.catalog(req.serviceIdentity.productCode));
  };

  purchaseContext = async (req: ServiceRequest, res: Response): Promise<void> => {
    const parsed = googlePlayPurchaseContextSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.googlePlay.purchaseContext(req.serviceIdentity.productCode, parsed.data));
  };

  verifyPurchase = async (req: ServiceRequest, res: Response): Promise<void> => {
    const parsed = googlePlayPurchaseVerifySchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    try {
      res.status(201).json(await this.googlePlay.verify(req.serviceIdentity.productCode, parsed.data));
    } catch (error) {
      if (error instanceof GooglePlayPublisherError && error.retryable) {
        serviceUnavailable(
          'Google Play purchase verification is temporarily unavailable. The purchase will be retried.',
          'google_play_publisher_temporarily_unavailable'
        );
      }
      throw error;
    }
  };
}
