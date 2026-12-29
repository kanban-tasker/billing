import { LeaseLostError } from '../domain/WorkLease.js';

/** Keeps one processing attempt alive; cancellation never implies rollback of a remote effect. */
export class RenewableWork {
  private readonly active = new Set<AbortController>();
  constructor(private readonly renewalMs: number) {}

  abort(): void {
    for (const controller of this.active) controller.abort(new LeaseLostError());
  }

  async run<T>(renew: () => Promise<boolean>, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    this.active.add(controller);
    let pending: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (pending || controller.signal.aborted) return;
      pending = renew().then(owned => {
        if (!owned) controller.abort(new LeaseLostError());
      }).catch(() => controller.abort(new LeaseLostError())).finally(() => { pending = undefined; });
    }, this.renewalMs);
    timer.unref();
    try {
      if (!await renew().catch(() => false)) throw new LeaseLostError();
      controller.signal.throwIfAborted();
      const result = await work(controller.signal);
      await pending;
      controller.signal.throwIfAborted();
      return result;
    } finally {
      clearInterval(timer);
      await pending;
      this.active.delete(controller);
    }
  }
}
