import { RateLimitStoreUnavailable, type RateLimitFailureReason } from './RateLimitCounter.js';

export type { RateLimitFailureReason } from './RateLimitCounter.js';

export interface RateLimitFailureDiagnostic {
  reason: RateLimitFailureReason;
  elapsedMs: number;
  pending: number;
}

const FAILURE_CODES: Readonly<Record<string, RateLimitFailureReason>> = {
  '55P03': 'lock-timeout', '57014': 'statement-timeout',
  '08000': 'connection', '08003': 'connection', '08006': 'connection', '57P01': 'connection',
  ECONNREFUSED: 'connection', ECONNRESET: 'connection', ETIMEDOUT: 'connection', ENOTFOUND: 'connection'
};

export class PostgresRateLimitExecutor {
  private pending = 0;
  private closed = false;
  private readonly running = new Set<Promise<unknown>>();

  constructor(
    private readonly capacity = 64,
    private readonly deadlineMs = 1500,
    private readonly diagnostic?: (value: RateLimitFailureDiagnostic) => void,
    private readonly settleTransport?: (includeInitialization: boolean) => Promise<void>
  ) {}

  run<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.closed || this.pending >= this.capacity) {
      const reason = this.closed ? 'closed' : 'admission';
      this.report(reason, 0);
      return Promise.reject(new RateLimitStoreUnavailable(reason));
    }

    this.pending += 1;
    const started = performance.now();
    let reported = false;
    let failed = false;
    const report = (reason: RateLimitFailureReason) => {
      if (reported) return;
      reported = true;
      this.report(reason, Math.round(performance.now() - started));
    };
    const cancellation = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        cancellation.abort();
        report('deadline');
        reject(new RateLimitStoreUnavailable('deadline'));
      }, this.deadlineMs);
    });
    const work = Promise.resolve().then(() => operation(cancellation.signal)).catch((error: unknown) => {
      failed = true;
      const reason = failureReason(error);
      report(reason);
      throw new RateLimitStoreUnavailable(reason);
    }).finally(async () => {
      try {
        await this.settleTransport?.(failed || cancellation.signal.aborted);
      } catch {
        throw new RateLimitStoreUnavailable();
      } finally {
        clearTimeout(timer);
        this.pending -= 1;
        this.running.delete(work);
      }
    });
    // A caller deadline does not prove SQL completion. Keep its slot until the
    // underlying operation settles; never launch a retry for an uncertain write.
    this.running.add(work);
    return Promise.race([work, deadline]);
  }

  // Called only after a confirmed failed autocommit statement, within its
  // existing run invocation. This neither admits work nor resets its deadline.
  settleFailedStatement(): Promise<void> {
    return this.settleTransport?.(true) ?? Promise.resolve();
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.running]);
  }

  private report(reason: RateLimitFailureReason, elapsedMs: number): void {
    // Diagnostics must not change admission, completion or caller semantics.
    try { this.diagnostic?.({ reason, elapsedMs, pending: this.pending }); } catch { /* isolated observer */ }
  }
}

function failureReason(error: unknown): RateLimitFailureReason {
  try {
    if (error instanceof RateLimitStoreUnavailable) return RateLimitStoreUnavailable.reasonOf(error);
    if (!(error instanceof Error)) return 'unknown';
    const name = error.name;
    if (name === 'KnexTimeoutError' || name === 'TimeoutError') return 'acquisition';
    const code = 'code' in error ? error.code : undefined;
    return typeof code === 'string' && Object.hasOwn(FAILURE_CODES, code) ? FAILURE_CODES[code]! : 'unknown';
  } catch {
    return 'unknown';
  }
}
