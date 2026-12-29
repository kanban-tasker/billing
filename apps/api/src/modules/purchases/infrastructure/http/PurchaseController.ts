import type { Response } from 'express';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { PurchaseService } from '../../application/PurchaseService.js';

@injectable()
export class PurchaseController {
  constructor(@inject(TYPES.PurchaseService) private readonly purchases: PurchaseService) {}

  list = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({
      items: await this.purchases.listRecent({
        billingAccountId: optionalNumber(req.query.billingAccountId),
        externalAccountId: optionalString(req.query.externalAccountId),
        search: optionalString(req.query.search),
        productCode: optionalString(req.query.productCode),
        planCode: optionalString(req.query.planCode),
        status: optionalString(req.query.status)
      })
    });
  };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
