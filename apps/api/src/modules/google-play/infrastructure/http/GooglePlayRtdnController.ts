import { inject, injectable } from 'inversify';
import type { Request, Response } from 'express';
import { TYPES } from '../../../../di/types.js';
import { GooglePlayRtdnService, type GooglePlayRtdnEnvelope } from '../../application/GooglePlayRtdnService.js';

@injectable()
export class GooglePlayRtdnController {
  constructor(@inject(TYPES.GooglePlayRtdnService) private readonly rtdn: GooglePlayRtdnService) {}

  receive = async (req: Request, res: Response): Promise<void> => {
    await this.rtdn.receive(req.header('authorization'), req.body as GooglePlayRtdnEnvelope);
    res.status(204).end();
  };
}
