import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { TYPES } from '../../../../di/types.js';
import { TimelineService } from '../../application/TimelineService.js';

@injectable()
export class TimelineController {
  constructor(@inject(TYPES.TimelineService) private readonly timeline: TimelineService) {}

  list = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({
      items: await this.timeline.list({
        productCode: optionalString(req.query.productCode),
        externalAccountId: optionalString(req.query.externalAccountId),
        billingAccountId: optionalNumber(req.query.billingAccountId)
      })
    });
  };

  listForAccount = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.timeline.list({ billingAccountId: Number(req.params.id) }) });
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
