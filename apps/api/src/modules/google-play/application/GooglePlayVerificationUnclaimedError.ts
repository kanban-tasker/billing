import { HttpError } from '../../../http/errors.js';

/** The app could not acquire the token lease. Another operation may still deliver the purchase. */
export class GooglePlayVerificationUnclaimedError extends HttpError {
  constructor() {
    super(503, 'Service Unavailable', 'This Google Play purchase is already being processed.', 'google_play_operation_busy');
  }
}
