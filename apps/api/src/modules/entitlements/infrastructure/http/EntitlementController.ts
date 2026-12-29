import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import { EntitlementService } from '../../application/EntitlementService.js';
import { putEntitlementsSchema } from './entitlement.schema.js';

@injectable()
export class EntitlementController {
  constructor(@inject(TYPES.EntitlementService) private readonly entitlements: EntitlementService) {}

  list = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.entitlements.list(String(req.params.productCode), String(req.params.planCode)) });
  };

  replace = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = putEntitlementsSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    const items = await this.entitlements.replace(String(req.params.productCode), String(req.params.planCode), parsed.data.entitlements, { admin: req.adminIdentity, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
    res.json({ items });
  };
}
