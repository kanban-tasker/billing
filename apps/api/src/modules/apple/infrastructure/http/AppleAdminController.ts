import { z } from 'zod';
import { badRequest } from '../../../../http/errors.js';
import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import { TYPES } from '../../../../di/types.js';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { AppleTransactionService } from '../../application/AppleTransactionService.js';

@injectable()
export class AppleAdminController {
  constructor(@inject(TYPES.AppleTransactionService) private readonly apple: AppleTransactionService) {}

  approveRecovery = async (req: AdminRequest, res: Response): Promise<void> => {
    const input = z.object({ productCode: z.string().min(1).max(120), environment: z.enum(['production', 'sandbox']),
      chainId: z.string().regex(/^\d{1,128}$/), source: z.number().int().positive(), destination: z.number().int().positive()
    }).strict().safeParse(req.body);
    if (!input.success) badRequest('Invalid subscription recovery approval.');
    await this.apple.approveRecovery(input.data, req.adminIdentity.subject);
    res.sendStatus(204);
  };

  requestTestNotification = async (_req: AdminRequest, res: Response): Promise<void> => {
    res.status(202).json(await this.apple.requestTestNotification());
  };

  getTestNotificationStatus = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json(await this.apple.getTestNotificationStatus(String(req.params.token)));
  };
}
