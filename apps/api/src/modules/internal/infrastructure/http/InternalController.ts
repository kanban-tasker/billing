import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import type { ServiceRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import { BillingApplicationService } from '../../application/BillingApplicationService.js';
import { accountContactRequestSchema, accountDeletionRequestSchema, checkoutRequestSchema, finalizeCheckoutRequestSchema, portalRequestSchema } from './internal.schema.js';

@injectable()
export class InternalController {
  constructor(@inject(TYPES.BillingApplicationService) private readonly billing: BillingApplicationService) {}

  listPlans = async (req: ServiceRequest, res: Response): Promise<void> => {
    res.json(await this.billing.listPlans(req.serviceIdentity.productCode));
  };

  getStatus = async (req: ServiceRequest, res: Response): Promise<void> => {
    res.json(await this.billing.getStatus(req.serviceIdentity.productCode, String(req.params.accountId)));
  };

  getEntitlements = async (req: ServiceRequest, res: Response): Promise<void> => {
    res.json(await this.billing.getEntitlements(req.serviceIdentity.productCode, String(req.params.accountId)));
  };

  createCheckout = async (req: ServiceRequest, res: Response): Promise<void> => {
    const parsed = checkoutRequestSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.status(201).json(await this.billing.createCheckoutSession(req.serviceIdentity.productCode, parsed.data));
  };

  finalizeCheckout = async (req: ServiceRequest, res: Response): Promise<void> => {
    const parsed = finalizeCheckoutRequestSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.billing.finalizeCheckoutSession(req.serviceIdentity.productCode, parsed.data));
  };

  createPortal = async (req: ServiceRequest, res: Response): Promise<void> => {
    const parsed = portalRequestSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.status(201).json(await this.billing.createPortalSession(req.serviceIdentity.productCode, parsed.data));
  };

  updateAccountContact = async (req: ServiceRequest, res: Response): Promise<void> => {
    const parsed = accountContactRequestSchema.safeParse({
      ...req.body,
      accountId: String(req.params.accountId)
    });
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.billing.updateAccountContact(req.serviceIdentity.productCode, parsed.data));
  };

  deleteAccount = async (req: ServiceRequest, res: Response): Promise<void> => {
    const parsed = accountDeletionRequestSchema.safeParse({
      ...req.body,
      accountId: String(req.params.accountId)
    });
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.billing.deleteAccount(req.serviceIdentity.productCode, {
      accountId: parsed.data.accountId,
      accountType: parsed.data.accountType,
      reason: parsed.data.reason ?? null,
      requestedBy: parsed.data.requestedBy ?? null
    }));
  };
}
