import { inject, injectable } from 'inversify';
import type { Request, Response } from 'express';
import { TYPES } from '../../../../di/types.js';
import { StripeWebhookService } from '../stripe/StripeWebhookService.js';

@injectable()
export class StripeWebhookController {
  constructor(@inject(TYPES.StripeWebhookService) private readonly webhooks: StripeWebhookService) {}

  receive = async (req: Request, res: Response): Promise<void> => {
    const signature = req.headers['stripe-signature'];
    res.json(await this.webhooks.handle(req.body as Buffer, typeof signature === 'string' ? signature : undefined));
  };
}
