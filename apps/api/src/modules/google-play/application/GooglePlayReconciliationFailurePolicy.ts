import { HttpError } from '../../../http/errors.js';
import { GooglePlayPublisherError } from '../domain/GooglePlayPublisher.js';

const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 60 * 60_000] as const;

export interface GooglePlayReconciliationRetryDecision {
  errorCode: string;
  nextAttemptAt: Date;
}

export class GooglePlayReconciliationFailurePolicy {
  static retry(error: unknown, previousAttempts: number, now: Date): GooglePlayReconciliationRetryDecision {
    const errorCode = safeCode(error);
    const index = Math.min(Math.max(previousAttempts, 0), RETRY_DELAYS_MS.length - 1);
    const policyDelay = RETRY_DELAYS_MS[index]!;
    const providerDelay = error instanceof GooglePlayPublisherError && error.retryable
      ? Math.max(error.retryAfterMs ?? 0, 0)
      : 0;
    return {
      errorCode,
      nextAttemptAt: new Date(now.getTime() + Math.max(policyDelay, providerDelay))
    };
  }
}

function safeCode(error: unknown): string {
  if (error instanceof HttpError && error.code) return error.code.slice(0, 120);
  if (error instanceof GooglePlayPublisherError) return error.code.slice(0, 120);
  if (error && typeof error === 'object' && 'code' in error) return String(error.code).slice(0, 120);
  return 'google_play_reconciliation_failed';
}
