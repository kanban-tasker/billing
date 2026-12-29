import { AsyncLocalStorage } from 'node:async_hooks';
import { injectable } from 'inversify';
import type { ClaimedBillingJob } from '../domain/JobQueue.js';
import type { JobExecutionContext } from '../domain/JobExecutionContext.js';
@injectable()
export class JobExecutionContextImpl implements JobExecutionContext {
  private static readonly scope = new AsyncLocalStorage<{ job: ClaimedBillingJob; signal?: AbortSignal | undefined }>();
  static current(): ClaimedBillingJob | undefined { const scope = this.scope.getStore(); scope?.signal?.throwIfAborted(); return scope?.job; }
  run<T>(job: ClaimedBillingJob, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return JobExecutionContextImpl.scope.run({ job, signal }, operation);
  }
}
