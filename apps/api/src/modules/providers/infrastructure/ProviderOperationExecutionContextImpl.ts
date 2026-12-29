import { AsyncLocalStorage } from 'node:async_hooks';
import { injectable } from 'inversify';
import type {
  ClaimedProviderOperation,
  ProviderOperationExecutionContext
} from '../domain/ProviderOperationRepository.js';

@injectable()
export class ProviderOperationExecutionContextImpl implements ProviderOperationExecutionContext {
  private static readonly storage = new AsyncLocalStorage<{
    operation: ClaimedProviderOperation;
    signal: AbortSignal;
  }>();

  static current(): ClaimedProviderOperation | undefined {
    const scope = this.storage.getStore();
    scope?.signal.throwIfAborted();
    return scope?.operation;
  }

  run<T>(operation: ClaimedProviderOperation, work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    return ProviderOperationExecutionContextImpl.storage.run({ operation, signal }, work);
  }
}
