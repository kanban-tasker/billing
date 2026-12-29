import { createHash } from 'node:crypto';
import { inject, injectable } from 'inversify';
import { z } from 'zod';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import { BillingApplicationService } from '../../../internal/application/BillingApplicationService.js';
import { AppleTransactionService } from '../../../apple/application/AppleTransactionService.js';
import { GooglePlayPurchaseService } from '../../../google-play/application/GooglePlayPurchaseService.js';
import { UsageService } from '../../../usage/application/UsageService.js';
import { accountContactRequestSchema, appleTransactionVerifySchema, googlePlayPurchaseVerifySchema, finalizeCheckoutRequestSchema } from '../../../internal/infrastructure/http/internal.schema.js';
import { usageReserveSchema, usageCommitSchema, usageReleaseSchema } from '../../../usage/infrastructure/http/usage.schema.js';
import type { BillingMutationIdentity } from '../../domain/BillingMutationRepository.js';

@injectable()
export class BillingMutationCommandAdapter {
  constructor(
    @inject(TYPES.BillingApplicationService) private readonly billing: BillingApplicationService,
    @inject(TYPES.AppleTransactionService) private readonly apple: AppleTransactionService,
    @inject(TYPES.GooglePlayPurchaseService) private readonly google: GooglePlayPurchaseService,
    @inject(TYPES.UsageService) private readonly usage: UsageService
  ) {}

  prepare(identity: BillingMutationIdentity, body: unknown): { fingerprint: string; run: () => Promise<unknown> } {
    const { productCode, accountId, kind } = identity;
    const parsed = z.record(z.string(), z.unknown()).safeParse(body);
    if (!parsed.success) badRequest('A mutation request object is required.');
    if (parsed.data.accountId !== undefined && parsed.data.accountId !== accountId)
      badRequest('Mutation account does not match.', 'billing_mutation_identity_conflict');
    const input = { ...parsed.data, accountId };
    const command = <T>(schema: z.ZodType<T>, work: (value: T) => Promise<unknown>) => {
      const value = schema.safeParse(input);
      if (!value.success) badRequest('Invalid mutation request.');
      return { fingerprint: createHash('sha256').update(JSON.stringify(value.data)).digest('hex'), run: () => work(value.data) };
    };
    switch (kind) {
      case 'Apple': return command(appleTransactionVerifySchema, value => this.apple.verify(productCode, value, identity.operationId));
      case 'GooglePlay': return command(googlePlayPurchaseVerifySchema, value => this.google.verify(productCode, value));
      case 'Checkout': return command(finalizeCheckoutRequestSchema, value => this.billing.finalizeCheckoutSession(productCode, value));
      case 'Contact': return command(accountContactRequestSchema, value => this.billing.updateAccountContact(productCode, value));
      case 'Reserve': return command(usageReserveSchema, value => this.usage.reserve(productCode, value));
      case 'Commit': return command(usageCommitSchema, value => this.usage.commit({ ...value, productCode, accountId }));
      case 'Release': return command(usageReleaseSchema, value => this.usage.release({ ...value, productCode, accountId }));
    }
  }
}
