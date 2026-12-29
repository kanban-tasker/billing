import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import { TYPES } from '../../../../di/types.js';
import { badRequest, serviceUnavailable } from '../../../../http/errors.js';
import type { ServiceRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { UsageService } from '../../application/UsageService.js';
import { UsageSummaryTransitionError } from '../../domain/UsageSummaryTransitionError.js';
import { usageCommitSchema, usageQuoteSchema, usageReleaseSchema, usageReserveSchema } from './usage.schema.js';

@injectable()
export class UsageInternalController {
  constructor(@inject(TYPES.UsageService) private readonly usage: UsageService) {}

  quote = async (req: ServiceRequest, res: Response): Promise<void> => {
    const parsed = usageQuoteSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.usage.quote(req.serviceIdentity.productCode, parsed.data));
  };

  reserve = async (req: ServiceRequest, res: Response): Promise<void> => {
    const parsed = usageReserveSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.status(201).json(await this.usage.reserve(req.serviceIdentity.productCode, parsed.data));
  };

  commit = async (req: ServiceRequest, res: Response): Promise<void> => {
    const parsed = usageCommitSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.usage.commit({ ...parsed.data, productCode: req.serviceIdentity.productCode }));
  };

  release = async (req: ServiceRequest, res: Response): Promise<void> => {
    const parsed = usageReleaseSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    await this.usage.release({ ...parsed.data, productCode: req.serviceIdentity.productCode });
    res.status(204).end();
  };

  summary = async (req: ServiceRequest, res: Response): Promise<void> => {
    try {
      res.json(await this.usage.summary(
        req.serviceIdentity.productCode,
        String(req.params.accountId),
        typeof req.query.meterCode === 'string' ? req.query.meterCode : undefined
      ));
    } catch (error) {
      if (error instanceof UsageSummaryTransitionError) {
        serviceUnavailable(
          'Billing is synchronizing the latest subscription and credit balance. Try again shortly.',
          'usage_summary_transition'
        );
      }
      throw error;
    }
  };
}
