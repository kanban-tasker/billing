import { HttpError } from '../../../http/errors.js';

/** No financial work started. The client rechecks soon, the worker can wait until the period starts. */
export class AppleRenewalPending extends HttpError {
  readonly retryAfterMs: number;

  constructor(delayMs: number) {
    super(503, 'Apple renewal has not started', 'Retry when the next period begins.',
      'apple_recovery_preflight_unavailable', Math.max(1, Math.min(60, Math.ceil(delayMs / 1000))));
    this.retryAfterMs = Math.max(1, Math.ceil(delayMs / 1000)) * 1000;
  }
}
