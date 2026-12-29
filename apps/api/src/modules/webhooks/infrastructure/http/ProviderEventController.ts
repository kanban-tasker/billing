import { inject, injectable, optional } from 'inversify';
import type { Response } from 'express';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { TYPES } from '../../../../di/types.js';
import { ProviderEventService } from '../../application/ProviderEventService.js';
import { badRequest } from '../../../../http/errors.js';
import { PayPalWebhookService } from '../paypal/PayPalWebhookService.js';
import { StripeWebhookService } from '../stripe/StripeWebhookService.js';
import { AppleWebhookService } from '../apple/AppleWebhookService.js';
import { GooglePlayReconciliationService } from '../../../google-play/application/GooglePlayReconciliationService.js';

@injectable()
export class ProviderEventController {
  constructor(
    @inject(TYPES.ProviderEventService) private readonly events: ProviderEventService,
    @inject(TYPES.StripeWebhookService) private readonly stripeWebhooks: StripeWebhookService,
    @inject(TYPES.PayPalWebhookService) private readonly paypalWebhooks: PayPalWebhookService,
    @inject(TYPES.AppleWebhookService) private readonly appleWebhooks: AppleWebhookService,
    @inject(TYPES.GooglePlayReconciliationService) @optional() private readonly googlePlay?: GooglePlayReconciliationService
  ) {}

  list = async (_req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.events.listRecent() });
  };

  attempts = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.events.listAttempts(Number(req.params.id)) });
  };

  reprocess = async (req: AdminRequest, res: Response): Promise<void> => {
    const row = await this.events.findById(Number(req.params.id));
    if (!row) badRequest('Provider event not found.');
    if (row.provider === 'stripe') {
      await this.stripeWebhooks.reprocess(Number(req.params.id), 'admin');
    } else if (row.provider === 'paypal') {
      await this.paypalWebhooks.reprocess(Number(req.params.id), 'admin');
    } else if (row.provider === 'apple') {
      await this.appleWebhooks.reprocess(Number(req.params.id), 'admin');
    } else if (row.provider === 'google_play') {
      await this.requireGooglePlay().processRtdn(Number(req.params.id), 'admin');
    } else {
      badRequest(`Unsupported provider event provider: ${String(row.provider)}`);
    }
    res.status(202).json({ accepted: true });
  };

  reprocessFailed = async (_req: AdminRequest, res: Response): Promise<void> => {
    const stripeCount = await this.stripeWebhooks.reprocessFailed();
    const paypalCount = await this.paypalWebhooks.reprocessFailed();
    const appleCount = await this.appleWebhooks.reprocessFailed();
    const googlePlayCount = this.googlePlay ? await this.googlePlay.reprocessFailed() : 0;
    res.status(202).json({
      accepted: true,
      count: stripeCount + paypalCount + appleCount + googlePlayCount,
      providers: { stripe: stripeCount, paypal: paypalCount, apple: appleCount, google_play: googlePlayCount }
    });
  };

  private requireGooglePlay(): GooglePlayReconciliationService {
    if (!this.googlePlay) badRequest('Google Play processing is not configured.');
    return this.googlePlay;
  }
}
