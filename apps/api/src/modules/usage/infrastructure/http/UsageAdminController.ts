import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import { TYPES } from '../../../../di/types.js';
import { badRequest, serviceUnavailable } from '../../../../http/errors.js';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { UsageService } from '../../application/UsageService.js';
import { UsageSummaryTransitionError } from '../../domain/UsageSummaryTransitionError.js';
import { grantSchema, meterSchema } from './usage.schema.js';

@injectable()
export class UsageAdminController {
  constructor(@inject(TYPES.UsageService) private readonly usage: UsageService) {}

  listMeters = async (_req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.usage.listMeters() });
  };

  upsertMeter = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = meterSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.status(201).json(await this.usage.upsertMeter(parsed.data));
  };

  listGrants = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.usage.listGrants(filters(req.query)) });
  };

  grantToAccount = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = grantSchema.strict().safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    const productCode = selectedProduct(req.query);
    res.status(201).json(await this.usage.grantToAccount(productCode, String(req.params.accountId), parsed.data));
  };

  accountSummary = async (req: AdminRequest, res: Response): Promise<void> => {
    const productCode = selectedProduct(req.query);
    const meterCode = typeof req.query.meterCode === 'string' ? req.query.meterCode : undefined;
    try {
      res.json(await this.usage.summary(productCode, String(req.params.accountId), meterCode));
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

  listEvents = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.usage.listEvents({
      ...filters(req.query),
      featureKey: typeof req.query.featureKey === 'string' ? req.query.featureKey : undefined
    }) });
  };

  listOutbox = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.usage.listOutbox({
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      sink: typeof req.query.sink === 'string' ? req.query.sink : undefined
    }) });
  };

  retryOutbox = async (req: AdminRequest, res: Response): Promise<void> => {
    await this.usage.retryOutbox(Number(req.params.id));
    res.status(204).end();
  };
}

// Route middleware authorizes the administrator. A customer ID alone cannot
// select the product because independent products may use the same ID.
function selectedProduct(query: AdminRequest['query']): string {
  const code = query.productCode;
  if (typeof code !== 'string' || !/^[a-z0-9_]{2,120}$/.test(code) ||
      Object.keys(query).some(key => key.startsWith('productCode['))) {
    badRequest('Specify one productCode query parameter.');
  }
  return code;
}

function filters(query: AdminRequest['query']) {
  return {
    productCode: selectedProduct(query),
    accountId: typeof query.accountId === 'string' ? query.accountId : undefined,
    meterCode: typeof query.meterCode === 'string' ? query.meterCode : undefined
  };
}
