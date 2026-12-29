import type { Response } from 'express';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { SubscriptionActionService } from '../../application/SubscriptionActionService.js';

@injectable()
export class SubscriptionActionController {
  constructor(@inject(TYPES.SubscriptionActionService) private readonly actions: SubscriptionActionService) {}

  cancel = async (req: AdminRequest, res: Response): Promise<void> => {
    res.status(202).json(await this.actions.cancelAtPeriodEnd({
      subscriptionId: Number(req.params.id),
      admin: req.adminIdentity,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    }));
  };

  resume = async (req: AdminRequest, res: Response): Promise<void> => {
    res.status(202).json(await this.actions.resume({
      subscriptionId: Number(req.params.id),
      admin: req.adminIdentity,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    }));
  };

  changePlan = async (req: AdminRequest, res: Response): Promise<void> => {
    const body = req.body as {
      planCode?: string;
      priceVariantCode?: string;
      currency?: string;
      returnUrl?: string;
      cancelUrl?: string;
    };
    if (!body.planCode) badRequest('planCode is required.');
    res.status(202).json(await this.actions.changePlan({
      subscriptionId: Number(req.params.id),
      planCode: body.planCode,
      priceVariantCode: body.priceVariantCode,
      currency: body.currency,
      returnUrl: body.returnUrl ?? 'http://localhost:4001/health?subscription_change=success',
      cancelUrl: body.cancelUrl ?? 'http://localhost:4001/health?subscription_change=cancel',
      admin: req.adminIdentity,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    }));
  };
}
