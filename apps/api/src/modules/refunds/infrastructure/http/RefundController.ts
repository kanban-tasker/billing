import type { Response } from 'express';
import { inject, injectable } from 'inversify';
import { z } from 'zod';
import { TYPES } from '../../../../di/types.js';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { RefundService } from '../../application/RefundService.js';

const refundRequestSchema = z.object({
  reason: z.string().optional()
});

@injectable()
export class RefundController {
  constructor(@inject(TYPES.RefundService) private readonly refunds: RefundService) {}

  list = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.refunds.list(queryFilters(req.query)) });
  };

  refundPurchase = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = refundRequestSchema.parse(req.body ?? {});
    res.status(202).json(await this.refunds.refundPurchase({
      purchaseId: Number(req.params.id),
      admin: req.adminIdentity,
      reason: parsed.reason,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    }));
  };
}

export function queryFilters(query: Record<string, unknown>) {
  return {
    billingAccountId: optionalNumber(query.billingAccountId),
    externalAccountId: optionalString(query.externalAccountId),
    search: optionalString(query.search),
    productCode: optionalString(query.productCode),
    planCode: optionalString(query.planCode),
    status: optionalString(query.status)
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
