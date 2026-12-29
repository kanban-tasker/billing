import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { conflict } from '../../../../http/errors.js';
import type { BillingMutationIdentity, BillingMutationReceipt, BillingMutationRepository } from '../../domain/BillingMutationRepository.js';
import { BillingMutationDao } from './BillingMutationDao.js';

@injectable()
export class BillingMutationRepositoryImpl implements BillingMutationRepository {
  constructor(@inject(TYPES.BillingMutationDao) private readonly dao: BillingMutationDao) {}
  admit(input: BillingMutationIdentity, fingerprint: string) { return this.dao.admit(input, fingerprint); }
  finish(input: BillingMutationIdentity, state: 'succeeded' | 'rejected' | 'uncertain', failureCode?: string) { return this.dao.finish(input, state, failureCode); }
  async reconcile(input: BillingMutationIdentity): Promise<BillingMutationReceipt> {
    const row = await this.dao.reconcile(input);
    if (row.kind !== input.kind) conflict('Mutation identity does not match.', 'billing_mutation_identity_conflict');
    // Expiry is only an attention signal, never permission to replay or erase.
    const abandoned = row.state === 'executing' && Date.now() - new Date(row.updated_at).getTime() > 300_000;
    return { ...input, fingerprint: row.fingerprint, state: abandoned ? 'uncertain' : row.state };
  }
}
