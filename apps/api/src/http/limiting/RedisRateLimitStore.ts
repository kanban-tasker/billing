import { createHash } from 'node:crypto';
import type { Options, Store, IncrementResponse } from 'express-rate-limit';
import type { RateLimitCounter } from './RateLimitCounter.js';
import { RateLimitStoreUnavailable } from './RateLimitCounter.js';

const INCREMENT = `
local hits = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {hits, ttl}
`;

const DECREMENT = `
local hits = tonumber(redis.call('GET', KEYS[1]) or '0')
if hits > 0 then redis.call('DECR', KEYS[1]) end
return 0
`;

export class RedisRateLimitStore implements Store {
  readonly localKeys = false;
  readonly prefix: string;
  private windowMs = 60_000;

  constructor(
    private readonly counter: RateLimitCounter,
    namespace: string,
    budget: string
  ) {
    this.prefix = `${namespace}:${budget}:`;
  }

  init(options: Options): void {
    this.windowMs = options.windowMs;
  }

  async increment(key: string): Promise<IncrementResponse> {
    const response = await this.counter.evaluate(INCREMENT, this.key(key), [String(this.windowMs)]);
    if (!Array.isArray(response) || response.length !== 2) throw new RateLimitStoreUnavailable();
    const [totalHits, remainingMs] = response.map(Number);
    if (!Number.isSafeInteger(totalHits) || totalHits! < 1 || !Number.isFinite(remainingMs) || remainingMs! < 0) {
      throw new RateLimitStoreUnavailable();
    }
    return { totalHits: totalHits!, resetTime: new Date(Date.now() + remainingMs!) };
  }

  async decrement(key: string): Promise<void> {
    await this.counter.evaluate(DECREMENT, this.key(key), []);
  }

  async resetKey(key: string): Promise<void> {
    await this.counter.evaluate("return redis.call('DEL', KEYS[1])", this.key(key), []);
  }

  private key(partition: string): string {
    const digest = createHash('sha256').update(partition).digest('hex');
    return `${this.prefix}${digest}`;
  }
}
