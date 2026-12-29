import type { Knex } from 'knex';
import { createRateLimitDatabase } from '../../db/RateLimitDatabase.js';
import { RateLimitPostgresTransport } from '../../db/RateLimitPostgresTransport.js';
import { MemoryStore, type Store } from 'express-rate-limit';
import type { BillingApiConfigYaml } from '../../config/schema.js';
import { PostgresRateLimitExecutor } from './PostgresRateLimitExecutor.js';
import { PostgresRateLimitDao } from './PostgresRateLimitDao.js';
import { PostgresRateLimitStore } from './PostgresRateLimitStore.js';
import { RedisRateLimitConnection } from './RedisRateLimitConnection.js';
import { RedisRateLimitStore } from './RedisRateLimitStore.js';
import { RATE_LIMIT_BUDGETS, rateLimitConfiguration } from './RateLimitConfiguration.js';
import type { RateLimitRuntime } from './RateLimitRuntime.js';

export class BillingRateLimitRuntime implements RateLimitRuntime {
  private readonly transport = new RateLimitPostgresTransport();
  private readonly executor = new PostgresRateLimitExecutor(64, 1500,
    process.env.BILLING_RATE_LIMIT_DIAGNOSTICS === 'true'
      ? value => console.info('BILLING_RATE_LIMIT_DIAGNOSTIC ' + JSON.stringify(value))
      : undefined, includeInitialization => this.transport.settle(includeInitialization));
  private readonly database: Knex | undefined;
  private readonly dao: PostgresRateLimitDao | undefined;
  private readonly redis: RedisRateLimitConnection | undefined;
  private readonly policy: ReturnType<typeof rateLimitConfiguration>;

  constructor(config: Pick<BillingApiConfigYaml, 'rateLimits' | 'redis' | 'database' | 'http'>, databaseOptions: Knex.Config) {
    this.policy = rateLimitConfiguration(config);

    if (config.database.client === 'pg') {
      this.database = createRateLimitDatabase(databaseOptions, this.policy.namespace, this.transport,
        config.rateLimits.postgres.poolMax);
      this.dao = new PostgresRateLimitDao(this.database, this.executor, this.policy.namespace);
    }

    if (this.policy.storage === 'redis') this.redis = new RedisRateLimitConnection(config.redis);
  }

  async start(): Promise<void> {
    try {
      await this.dao?.register(this.policy.fingerprint, this.policy.storage);

      if (this.policy.storage === 'postgres') {
        await this.dao!.verifyCapabilities(this.policy.fingerprint);
        await this.dao!.prepare();
      }

      await this.redis?.connect();
    } catch (error) {
      await this.shutdown();
      throw error;
    }
  }

  async probe(): Promise<void> {
    if (this.policy.storage === 'postgres') await this.dao!.probe(this.policy.fingerprint);
    if (this.redis) await this.redis.evaluate('return 1', 'billing-readiness', []);
  }

  store(budget: string): Store {
    if (!RATE_LIMIT_BUDGETS.includes(budget as typeof RATE_LIMIT_BUDGETS[number])) {
      throw new Error('Unknown Billing rate-limit budget.');
    }
    if (this.redis) return new RedisRateLimitStore(this.redis, this.policy.namespace, budget);
    if (this.policy.storage === 'postgres') return new PostgresRateLimitStore(this.dao!, this.policy.namespace, budget);
    return new MemoryStore();
  }

  async cleanup(signal?: AbortSignal): Promise<void> {
    if (this.policy.storage !== 'postgres') return;

    // Durable job ownership selects a sweep. Start with the oldest expired
    // window across budgets and stop after four indexed batches.
    for (let batch = 0; batch < 4; batch++) {
      signal?.throwIfAborted();
      if (await this.dao!.cleanupNext(500) === 0) return;
    }
  }

  async shutdown(): Promise<void> {
    this.redis?.destroy();
    await this.executor.shutdown();
    await this.transport.shutdown();
    await this.database?.destroy();
  }
}
