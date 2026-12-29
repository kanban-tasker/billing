import type { Response } from 'express';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { queryFilters } from '../../../refunds/infrastructure/http/RefundController.js';
import { DisputeService } from '../../application/DisputeService.js';

@injectable()
export class DisputeController {
  constructor(@inject(TYPES.DisputeService) private readonly disputes: DisputeService) {}

  list = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.disputes.list(queryFilters(req.query)) });
  };
}
