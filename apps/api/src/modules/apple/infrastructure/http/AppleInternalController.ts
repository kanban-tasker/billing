import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import type { ServiceRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { AppleTransactionService } from '../../application/AppleTransactionService.js';
import { ApplePurchaseContextService } from '../../../review-access/application/ApplePurchaseContextService.js';
import { appleSubscriptionResolutionSchema, applePurchaseContextSchema, appleTransactionVerifySchema } from '../../../internal/infrastructure/http/internal.schema.js';

@injectable()
export class AppleInternalController {
  constructor(
    @inject(TYPES.AppleTransactionService) private readonly apple: AppleTransactionService,
    @inject(TYPES.ApplePurchaseContextService) private readonly purchaseContext: ApplePurchaseContextService
  ) {}

  getPurchaseContext = async (req: ServiceRequest, res: Response): Promise<void> => {
    const parsed = applePurchaseContextSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.purchaseContext.getOrCreate({
      productCode: req.serviceIdentity.productCode,
      ...parsed.data
    }));
  };

  resolveTransaction = async (req: ServiceRequest, res: Response): Promise<void> => {
    const parsed = appleSubscriptionResolutionSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.setHeader('Cache-Control', 'no-store');
    res.json(await this.apple.resolve(req.serviceIdentity.productCode, parsed.data.accountId, parsed.data.signedTransactionInfo));
  };

  verifyTransaction = async (req: ServiceRequest, res: Response): Promise<void> => {
    const parsed = appleTransactionVerifySchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.status(201).json(await this.apple.verify(req.serviceIdentity.productCode, parsed.data));
  };
}
