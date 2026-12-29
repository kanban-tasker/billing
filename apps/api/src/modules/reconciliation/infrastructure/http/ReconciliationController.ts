import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import { z } from 'zod';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { ReconciliationService } from '../../application/ReconciliationService.js';

const runSchema = z.object({
  provider: z.enum(['stripe', 'paypal', 'apple']).default('stripe'),
  repair: z.boolean().default(false)
});

@injectable()
export class ReconciliationController {
  constructor(@inject(TYPES.ReconciliationService) private readonly reconciliation: ReconciliationService) {}

  list = async (_req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.reconciliation.listRuns() });
  };

  create = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = runSchema.safeParse(req.body ?? {});
    if (!parsed.success) badRequest(parsed.error.message);
    res.status(202).json(await this.reconciliation.run(parsed.data));
  };

  items = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.reconciliation.listItems(Number(req.params.id)) });
  };
}
