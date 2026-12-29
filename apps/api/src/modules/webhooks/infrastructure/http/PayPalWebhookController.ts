import { inject, injectable } from 'inversify';
import type { Request, Response } from 'express';
import { TYPES } from '../../../../di/types.js';
import { PayPalWebhookService } from '../paypal/PayPalWebhookService.js';

@injectable()
export class PayPalWebhookController {
  constructor(@inject(TYPES.PayPalWebhookService) private readonly webhooks: PayPalWebhookService) {}

  receive = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.webhooks.handle(req.body as Buffer, req.headers));
  };
}
