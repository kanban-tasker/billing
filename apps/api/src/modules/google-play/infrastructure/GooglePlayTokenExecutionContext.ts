import { AsyncLocalStorage } from 'node:async_hooks';
import type { GooglePlayTokenClaim } from '../domain/GooglePlayPurchaseTokenRepository.js';

/** Carries exclusive token authority into persistence without exposing SQL to use cases. */
export class GooglePlayTokenExecutionContext {
  private static readonly storage = new AsyncLocalStorage<{ claim: GooglePlayTokenClaim; signal: AbortSignal }>();

  static current(): GooglePlayTokenClaim | undefined {
    const scope = this.storage.getStore();
    scope?.signal.throwIfAborted();
    return scope?.claim;
  }

  static signal(): AbortSignal | undefined {
    const scope = this.storage.getStore();
    scope?.signal.throwIfAborted();
    return scope?.signal;
  }

  static run<T>(claim: GooglePlayTokenClaim, signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    return this.storage.run({ claim, signal }, operation);
  }
}
