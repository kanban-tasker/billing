import type { Response } from 'express';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { CheckoutMaintenanceService } from '../../application/CheckoutMaintenanceService.js';

@injectable()
export class CheckoutMaintenanceController {
  constructor(@inject(TYPES.CheckoutMaintenanceService) private readonly maintenance: CheckoutMaintenanceService) {}

  list = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({
      items: await this.maintenance.list({
        productCode: optionalString(req.query.productCode),
        status: optionalString(req.query.status),
        externalAccountId: optionalString(req.query.externalAccountId),
        search: optionalString(req.query.search)
      })
    });
  };

  markExpired = async (_req: AdminRequest, res: Response): Promise<void> => {
    res.status(202).json({ expiredCount: await this.maintenance.markExpiredCandidates() });
  };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
