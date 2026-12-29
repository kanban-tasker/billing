import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import { z } from 'zod';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import type { ServiceRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { AccountDeletionService } from '../../application/AccountDeletionService.js';
import type { AccountDeletionIdentity, AccountDeletionSnapshot } from '../../domain/AccountDeletionRepository.js';

const acceptance = z.object({ accountType: z.enum(['user', 'team', 'organization', 'workspace']) }).strict();
const confirmation = z.object({}).strict();

@injectable()
export class AccountDeletionInternalController {
  constructor(@inject(TYPES.AccountDeletionService) private readonly service: AccountDeletionService) {}

  accept = async (request: ServiceRequest, response: Response): Promise<void> => {
    const parsed = acceptance.safeParse(request.body);

    if (!parsed.success)
      badRequest('The account deletion request is invalid.');

    this.respond(response, await this.service.accept({ ...this.identity(request), accountType: parsed.data.accountType }));
  };

  status = async (request: ServiceRequest, response: Response): Promise<void> => {
    const include = request.query.includeResultDetails;

    if (include !== undefined && include !== 'true' && include !== 'false')
      badRequest('The result detail option is invalid.');

    const identity = this.identity(request);
    const operation = await this.service.status(identity);

    if (include === 'true' && ['ready_for_product_confirmation', 'completed'].includes(operation.status)) {
      this.respond(response, { ...operation, resultDetails: await this.service.resultDetails(identity) });

      return;
    }

    this.respond(response, operation);
  };

  confirm = async (request: ServiceRequest, response: Response): Promise<void> => {
    if (!confirmation.safeParse(request.body ?? {}).success)
      badRequest('The account deletion confirmation is invalid.');

    this.respond(response, await this.service.confirm(this.identity(request)));
  };

  private identity(request: ServiceRequest): AccountDeletionIdentity {
    return {
      productCode: request.serviceIdentity.productCode,
      accountId: String(request.params.accountId),
      operationId: String(request.params.operationId)
    };
  }

  private respond(response: Response, result: AccountDeletionSnapshot & { resultDetails?: unknown }): void {
    const pending = result.status === 'pending' || result.status === 'processing';

    if (pending)
      response.setHeader('Retry-After', '30');

    response.status(pending ? 202 : 200).json(result);
  }
}
