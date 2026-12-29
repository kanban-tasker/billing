import { inject, injectable } from 'inversify';
import type { Request, Response } from 'express';
import { TYPES } from '../../../../di/types.js';
import { MetronomeWebhookService } from '../metronome/MetronomeWebhookService.js';

@injectable()
export class MetronomeWebhookController {
  constructor(@inject(TYPES.MetronomeWebhookService) private readonly webhooks: MetronomeWebhookService) {}

  handle = async (req: Request, res: Response): Promise<void> => {
    res.status(202).json(await this.webhooks.handle(req.body as Buffer, req.headers));
  };
}
