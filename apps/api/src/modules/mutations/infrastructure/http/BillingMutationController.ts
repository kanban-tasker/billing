import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import { z } from 'zod';
import type { LoggerService } from '../../../../logging/LoggerService.js';
import { timeAppleVerification } from '../../../../telemetry/AppleVerificationTiming.js';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import type { ServiceRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { BillingMutationService } from '../../application/BillingMutationService.js';
import { BillingMutationCommandAdapter } from './BillingMutationCommandAdapter.js';

export const mutationKindSchema = z.enum(['Apple', 'GooglePlay', 'Checkout', 'Contact', 'Reserve', 'Commit', 'Release']);
const identitySchema = z.object({ accountId: z.string().min(1).max(255),
  operationId: z.string().uuid(), kind: mutationKindSchema });

@injectable()
export class BillingMutationController {
  constructor(@inject(TYPES.BillingMutationService) private readonly mutations: BillingMutationService,
    @inject(TYPES.LoggerService) private readonly logger: LoggerService,
    @inject(TYPES.BillingMutationCommandAdapter) private readonly commands: BillingMutationCommandAdapter) {}

  private identity(req: ServiceRequest) {
    const parsed = identitySchema.safeParse(req.params);
    if (!parsed.success) badRequest('Invalid mutation identity.');
    return { ...parsed.data, operationId: parsed.data.operationId.toLowerCase(), productCode: req.serviceIdentity.productCode };
  }

  execute = async (req: ServiceRequest, res: Response): Promise<void> => {
    const identity = this.identity(req);
    const command = this.commands.prepare(identity, req.body);
    const execute = () => this.mutations.execute(identity, command.fingerprint, command.run);
    const value = identity.kind === 'Apple'
      ? await timeAppleVerification(this.logger, 'appleAdmissionMs', execute)
      : await execute();
    if (value === undefined) res.status(204).end();
    else res.json(value);
  };

  reconcile = async (req: ServiceRequest, res: Response): Promise<void> => {
    const receipt = await this.mutations.reconcile(this.identity(req));
    res.json({ operationId: receipt.operationId, accountId: receipt.accountId, kind: receipt.kind, state: receipt.state });
  };
}
