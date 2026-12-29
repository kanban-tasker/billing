import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { HttpError, conflict, serviceUnavailable } from '../../../http/errors.js';
import { GooglePlayVerificationUnclaimedError } from '../../google-play/application/GooglePlayVerificationUnclaimedError.js';
import type { BillingMutationIdentity, BillingMutationRepository } from '../domain/BillingMutationRepository.js';

const PLAY_VERIFICATION_NOT_STARTED = 'google_play_verification_not_started';

@injectable()
export class BillingMutationService {
  constructor(@inject(TYPES.BillingMutationRepository) private readonly receipts: BillingMutationRepository) {}

  async execute<T>(identity: BillingMutationIdentity, fingerprint: string, work: () => Promise<T>): Promise<T> {
    if (!await this.receipts.admit(identity, fingerprint))
      conflict('This request already has a receipt. Reconcile its outcome; do not replay it.', 'billing_mutation_already_recorded');
    let result: T;
    try { result = await work(); }
    catch (error) {
      // Only the failed lease claim proves this attempt never entered fulfillment.
      // Signal it to the caller only after persisting the terminal receipt.
      if (identity.kind === 'GooglePlay' && error instanceof GooglePlayVerificationUnclaimedError) {
        await this.receipts.finish(identity, 'rejected', PLAY_VERIFICATION_NOT_STARTED);
        serviceUnavailable(error.message, PLAY_VERIFICATION_NOT_STARTED);
      }
      // Unknown failures may have happened after a financial write.
      const rejected = this.definitelyRejected(identity, error);
      await this.receipts.finish(identity, rejected ? 'rejected' : 'uncertain',
        rejected && error instanceof HttpError ? error.code : undefined);
      // A matching string from inside work cannot stand in for a rejected receipt.
      if (identity.kind === 'GooglePlay' && error instanceof HttpError && error.code === PLAY_VERIFICATION_NOT_STARTED)
        serviceUnavailable('This Google Play purchase is already being processed.', 'google_play_operation_busy');
      throw error;
    }
    await this.receipts.finish(identity, 'succeeded');
    return result;
  }

  reconcile(identity: BillingMutationIdentity) { return this.receipts.reconcile(identity); }

  private definitelyRejected(identity: BillingMutationIdentity, error: unknown): boolean {
    if (!(error instanceof HttpError)) return false;
    if (identity.kind === 'Apple') {
      // Both responses precede fulfillment; other failures may follow financial writes.
      return (error.status === 400 && ['apple_account_binding_mismatch', 'apple_recovery_invalid_proof'].includes(error.code ?? '')) ||
        (error.status === 503 && error.code === 'apple_recovery_preflight_unavailable') ||
        (error.status === 409 && ['apple_recovery_unavailable', 'apple_recovery_review_required'].includes(error.code ?? '')) ||
        (error.status === 403 && error.code === 'test_purchase_not_authorized');
    }
    return identity.kind === 'Reserve' && error.status === 409 &&
      ['usage_account_no_credits', 'usage_credits_insufficient'].includes(error.code ?? '');
  }
}
