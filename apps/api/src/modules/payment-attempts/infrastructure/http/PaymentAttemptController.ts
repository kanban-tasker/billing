import type { Response } from 'express';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { queryFilters } from '../../../refunds/infrastructure/http/RefundController.js';
import { PaymentAttemptService } from '../../application/PaymentAttemptService.js';

@injectable()
export class PaymentAttemptController {
  constructor(@inject(TYPES.PaymentAttemptService) private readonly attempts: PaymentAttemptService) {}

  list = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.attempts.list(queryFilters(req.query)) });
  };
}
