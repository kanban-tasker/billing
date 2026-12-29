export interface RateLimitCounter {
  evaluate(script: string, key: string, arguments_: string[]): Promise<unknown>;
}

export type RateLimitFailureReason = 'closed' | 'admission' | 'deadline' | 'acquisition' |
  'lock-timeout' | 'statement-timeout' | 'connection' | 'store' | 'unknown';

const failureReasons = new Set(['closed', 'admission', 'deadline', 'acquisition', 'lock-timeout',
  'statement-timeout', 'connection', 'store', 'unknown']);

export function isRateLimitFailureReason(value: unknown): value is RateLimitFailureReason {
  return typeof value === 'string' && failureReasons.has(value);
}

export class RateLimitStoreUnavailable extends Error {
  readonly #reason: RateLimitFailureReason;

  constructor(reason: RateLimitFailureReason = 'store') {
    super('The shared rate-limit store is unavailable.');
    this.name = 'RateLimitStoreUnavailable';
    this.#reason = isRateLimitFailureReason(reason) ? reason : 'unknown';
  }

  get reason(): RateLimitFailureReason {
    return this.#reason;
  }

  static reasonOf(error: RateLimitStoreUnavailable): RateLimitFailureReason {
    try {
      return error.#reason;
    } catch {
      return 'unknown';
    }
  }
}
