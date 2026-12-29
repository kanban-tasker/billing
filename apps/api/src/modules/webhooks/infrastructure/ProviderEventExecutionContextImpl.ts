import { AsyncLocalStorage } from 'node:async_hooks';
import { injectable } from 'inversify';
import type { ProviderEventClaim, ProviderEventExecutionContext } from '../domain/ProviderEventClaim.js';
@injectable()
export class ProviderEventExecutionContextImpl implements ProviderEventExecutionContext {
  private static readonly storage = new AsyncLocalStorage<{ claim: ProviderEventClaim; signal?: AbortSignal | undefined }>();
  static current(): ProviderEventClaim | undefined { const scope = this.storage.getStore(); scope?.signal?.throwIfAborted(); return scope?.claim; }
  run<T>(claim: ProviderEventClaim, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> { return ProviderEventExecutionContextImpl.storage.run({ claim, signal }, operation); }
  current(): ProviderEventClaim | undefined { return ProviderEventExecutionContextImpl.current(); }
}
