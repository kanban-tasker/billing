import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import { TYPES } from '../../../../di/types.js';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { BillingActivityBackfillService } from '../../application/BillingActivityBackfillService.js';
import { BillingActivityService } from '../../application/BillingActivityService.js';
import type { BillingActivityFilters } from '../../application/BillingActivityDtos.js';

@injectable()
export class BillingActivityController {
  constructor(
    @inject(TYPES.BillingActivityService) private readonly activity: BillingActivityService,
    @inject(TYPES.BillingActivityBackfillService) private readonly backfillService: BillingActivityBackfillService
  ) {}

  list = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.activity.list(filtersFromQuery(req.query)) });
  };

  listForAccount = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.activity.list({ ...filtersFromQuery(req.query), billingAccountId: Number(req.params.id) }) });
  };

  backfill = async (_req: AdminRequest, res: Response): Promise<void> => {
    res.json(await this.backfillService.backfillActivity());
  };
}

function filtersFromQuery(query: AdminRequest['query']): BillingActivityFilters {
  return {
    productCode: typeof query.productCode === 'string' ? query.productCode : undefined,
    externalAccountId: typeof query.externalAccountId === 'string' ? query.externalAccountId : undefined,
    planCode: typeof query.planCode === 'string' ? query.planCode : undefined,
    provider: typeof query.provider === 'string' ? query.provider as BillingActivityFilters['provider'] : undefined,
    activityType: typeof query.activityType === 'string' ? query.activityType as BillingActivityFilters['activityType'] : undefined,
    status: typeof query.status === 'string' ? query.status : undefined,
    search: typeof query.search === 'string' ? query.search : undefined
  };
}
