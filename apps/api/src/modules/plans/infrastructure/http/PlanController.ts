import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import { PlanService } from '../../application/PlanService.js';
import { planSchema, planUpdateSchema } from './plan.schema.js';

@injectable()
export class PlanController {
  constructor(@inject(TYPES.PlanService) private readonly plans: PlanService) {}

  list = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.plans.list(String(req.params.productCode)) });
  };

  create = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = planSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    const plan = await this.plans.create(String(req.params.productCode), parsed.data, { admin: req.adminIdentity, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
    res.status(201).json(plan);
  };

  update = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = planUpdateSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.plans.update(String(req.params.productCode), String(req.params.planCode), parsed.data, { admin: req.adminIdentity, ipAddress: req.ip, userAgent: req.headers['user-agent'] }));
  };
}
