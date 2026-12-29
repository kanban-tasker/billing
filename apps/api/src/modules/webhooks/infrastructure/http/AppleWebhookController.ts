import { inject, injectable } from 'inversify';
import type { Request, Response } from 'express';
import { TYPES } from '../../../../di/types.js';
import { AppleWebhookService } from '../apple/AppleWebhookService.js';

@injectable()
export class AppleWebhookController {
  constructor(@inject(TYPES.AppleWebhookService) private readonly webhooks: AppleWebhookService) {}

  receive = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.webhooks.handle(req.body as Buffer));
  };
}
