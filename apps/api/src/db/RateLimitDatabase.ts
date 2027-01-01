import knex, { type Knex } from 'knex';
import { createHash } from 'node:crypto';
import { RateLimitStoreUnavailable } from '../http/limiting/RateLimitCounter.js';
import { RateLimitPostgresTransport } from './RateLimitPostgresTransport.js';
import { DatabaseStageTiming } from '../telemetry/DatabaseStageTiming.js';
import { RateLimitPoolDiagnostics } from './RateLimitPoolDiagnostics.js';

export function createRateLimitDatabase(options: Knex.Config, namespace: string,
  transport = new RateLimitPostgresTransport(), poolMax = 2): Knex {
  try {
    if (!Number.isSafeInteger(poolMax) || poolMax < 1 || poolMax > 16) {
      throw new RateLimitStoreUnavailable();
    }
    const connection = options.connection as Record<string, unknown>;
    const connectionString = new URL(String(connection.connectionString));
    // Match the driver's URL/object/environment precedence, including empty URL values.
    const explicitOptions = connectionString.searchParams.getAll('options').at(-1) ?? connection.options;
    const settings = explicitOptions || process.env.PGOPTIONS || '';
    connectionString.searchParams.set('options', `${settings} -c lock_timeout=250 -c statement_timeout=1000`);
    connectionString.searchParams.set('application_name', rateLimitApplicationName(namespace));
    connectionString.searchParams.set('statement_timeout', '1000');
    connectionString.searchParams.set('lock_timeout', '250');
    // pg's query_timeout rejects a callback without retiring its active stream.
    connectionString.searchParams.delete('query_timeout');
    // Cold TLS/authentication shares the executor's unchanged caller deadline.
    // Retained admission still covers actual transport settlement after that deadline.
    const limiterConnection = { ...connection, connectionString: connectionString.toString(), connectionTimeoutMillis: 1000,
      statement_timeout: 1000, lock_timeout: 250, query_timeout: 0, stream: transport.createStream };

    const database = knex({
      ...options,
      connection: limiterConnection,
      // Keep healthy sockets across the minute between cleanup sweeps, with
      // scheduling slack. Only free connections get this idle lifetime.
      pool: { min: 0, max: poolMax, idleTimeoutMillis: 75_000, afterCreate: transport.afterCreate },
      acquireConnectionTimeout: 1000,
      // Driver/pool diagnostics may contain connection or authentication details.
      log: { error: () => undefined, warn: () => undefined, debug: () => undefined, deprecate: () => undefined }
    });

    transport.bindPool(database.client.pool!);
    new RateLimitPoolDiagnostics(database.client.pool!, undefined, poolMax);
    new DatabaseStageTiming(database, 'limiter');
    return database;
  } catch {
    throw new RateLimitStoreUnavailable();
  }
}

export function rateLimitApplicationName(namespace: string): string {
  return `billing-rate-limit:${createHash('sha256').update(namespace).digest('hex').slice(0, 12)}`;
}
