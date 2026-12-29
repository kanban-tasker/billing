import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { TYPES } from '../../../../di/types.js';
import { AccountService } from '../../application/AccountService.js';

@injectable()
export class AccountController {
  constructor(@inject(TYPES.AccountService) private readonly accounts: AccountService) {}

  list = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({
      items: await this.accounts.listRecent({
        productCode: optionalString(req.query.productCode),
        search: optionalString(req.query.search)
      })
    });
  };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
