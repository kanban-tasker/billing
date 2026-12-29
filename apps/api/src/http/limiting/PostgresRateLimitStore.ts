import { createHash } from 'node:crypto';
import type { IncrementResponse, Options, Store } from 'express-rate-limit';
import type { PostgresRateLimitDao } from './PostgresRateLimitDao.js';

export class PostgresRateLimitStore implements Store {
  readonly localKeys = false;
  readonly prefix: string;
  private windowMs = 60000;

  constructor(private readonly dao: PostgresRateLimitDao, namespace: string, private readonly budget: string) {
    this.prefix = `${namespace}:${budget}:`;
  }

  init(options: Options): void {
    this.windowMs = options.windowMs;
  }

  async increment(key: string): Promise<IncrementResponse> {
    const value = await this.dao.increment(this.budget, digest(key), this.windowMs);
    return { totalHits: value.totalHits, resetTime: new Date(Date.now() + value.remainingMs) };
  }

  decrement(key: string): Promise<void> {
    return this.dao.decrement(this.budget, digest(key));
  }

  resetKey(key: string): Promise<void> {
    return this.dao.resetKey(this.budget, digest(key));
  }
}

function digest(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}
