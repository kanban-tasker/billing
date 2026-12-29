import { providerHealth } from './ProviderHealth.js';
import { randomUUID } from 'node:crypto';
import { inject, injectable, optional } from 'inversify';
import { TYPES } from '../di/types.js';
import { drainState } from './DrainState.js';
import { buildIdentity } from './BuildIdentity.js';
import { rateLimitRuntime } from '../http/limiting/RateLimitStorage.js';
import type { RateLimitRuntime } from '../http/limiting/RateLimitRuntime.js';
import { RuntimeDatabaseDao } from './RuntimeDatabaseDao.js';

@injectable()
export class RuntimeReadiness {
  private readonly bootId = randomUUID();
  private readonly startedAt = new Date().toISOString();
  private pending: Promise<boolean> | undefined;
  private checkedAt = 0;
  private healthy = false;

  constructor(
    @inject(TYPES.RuntimeDatabaseDao) private readonly database: RuntimeDatabaseDao,
    @inject(TYPES.RateLimitRuntime) @optional() private readonly limiter: RateLimitRuntime = rateLimitRuntime
  ) {}

  check(): Promise<boolean> {
    if (drainState.draining || providerHealth().status !== 'ok') return Promise.resolve(false);
    if (this.pending) return this.pending;
    if (Date.now() - this.checkedAt < 500) return Promise.resolve(this.healthy);
    this.pending = this.probe().finally(() => {
      this.checkedAt = Date.now();
      this.pending = undefined;
    });
    return this.pending;
  }

  snapshot() {
    return {
      bootId: this.bootId,
      startedAt: this.startedAt,
      releaseId: buildIdentity.releaseId,
      draining: drainState.draining,
      dependencyReady: this.healthy,
      pool: this.database.poolSnapshot()
    };
  }

  private async probe(): Promise<boolean> {
    try {
      await this.database.probe();
      await this.limiter.probe();
      this.healthy = !drainState.draining;
    } catch {
      this.healthy = false;
    }
    return this.healthy;
  }
}
