type PoolFailureEvent = 'acquisition' | 'creation';

type ObservedPool = {
  on(event: 'acquireFail' | 'createFail', listener: (id: number, error: unknown) => void): unknown;
  on(event: 'poolDestroyRequest', listener: () => void): unknown;
  removeListener(event: 'acquireFail' | 'createFail', listener: (id: number, error: unknown) => void): unknown;
  removeListener(event: 'poolDestroyRequest', listener: () => void): unknown;
  numUsed(): number;
  numFree(): number;
  numPendingCreates(): number;
  numPendingAcquires(): number;
};

export type RateLimitPoolFailure = {
  event: PoolFailureEvent;
  used: number | null;
  free: number | null;
  creating: number | null;
  waiting: number | null;
};

/** Failure-time counts distinguish pool contention from connection initialization. */
export class RateLimitPoolDiagnostics {
  private stopped = false;

  constructor(private readonly pool: ObservedPool,
    private readonly report: (value: RateLimitPoolFailure) => void = value => {
      console.warn('BILLING_RATE_LIMIT_POOL_FAILURE ' + JSON.stringify(value));
    }, private readonly poolMax = 2) {
    pool.on('acquireFail', this.acquisitionFailed);
    pool.on('createFail', this.creationFailed);
    pool.on('poolDestroyRequest', this.dispose);
  }

  dispose = (): void => {
    if (this.stopped) return;
    this.stopped = true;
    this.pool.removeListener('acquireFail', this.acquisitionFailed);
    this.pool.removeListener('createFail', this.creationFailed);
    this.pool.removeListener('poolDestroyRequest', this.dispose);
  };

  private acquisitionFailed = (): void => this.observe('acquisition');
  private creationFailed = (): void => this.observe('creation');

  private observe(event: PoolFailureEvent): void {
    if (this.stopped) return;
    try {
      // Tarn emits acquireFail before removing that waiter, and createFail after
      // removing the failed creation. These are snapshots, not causal verdicts.
      this.report({
        event,
        used: boundedCount(() => this.pool.numUsed(), this.poolMax),
        free: boundedCount(() => this.pool.numFree(), this.poolMax),
        creating: boundedCount(() => this.pool.numPendingCreates(), this.poolMax),
        waiting: boundedCount(() => this.pool.numPendingAcquires(), 64)
      });
    } catch {
      // Observability must not alter native failure delivery or pool ownership.
    }
  }
}

function boundedCount(read: () => number, maximum: number): number | null {
  try {
    const value = read();
    return Number.isSafeInteger(value) && value >= 0 && value <= maximum ? value : null;
  } catch {
    return null;
  }
}
