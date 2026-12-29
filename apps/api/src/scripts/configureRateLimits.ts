import { BillingApiConfigSchema } from '../config/schema.js';
import { configService } from '../config.js';
import { db, createKnexConfig } from '../db/knex.js';
import { createRateLimitDatabase } from '../db/RateLimitDatabase.js';
import { RuntimeDatabaseDao } from '../hosting/RuntimeDatabaseDao.js';
import { PostgresRateLimitDao } from '../http/limiting/PostgresRateLimitDao.js';
import { PostgresRateLimitExecutor } from '../http/limiting/PostgresRateLimitExecutor.js';
import { rateLimitConfiguration } from '../http/limiting/RateLimitConfiguration.js';

const options = BillingApiConfigSchema.parse({
  rateLimits: configService.get('rateLimits'), redis: configService.get('redis'),
  database: configService.get('database'), http: configService.get('http'), jobs: configService.get('jobs')
});
const policy = rateLimitConfiguration(options);
const executor = new PostgresRateLimitExecutor();
const limiterDb = options.database.client === 'pg' ? createRateLimitDatabase(createKnexConfig(), policy.namespace) : undefined;
const dao = limiterDb ? new PostgresRateLimitDao(limiterDb, executor, policy.namespace) : undefined;

try {
  if (options.database.client !== 'pg') throw new Error('Shared rate-limit configuration requires PostgreSQL.');

  await new RuntimeDatabaseDao(db).assertCompatible();
  const current = await dao!.configuration();
  console.log(JSON.stringify({ current, desired: policy }));
  if (process.argv.includes('--apply')) {
    validateStoppedTransition(process.argv.slice(2));
    const expected = argument('--expected-fingerprint=');
    if (!expected || !/^[a-f0-9]{64}$/.test(expected)) throw new Error('An expected fingerprint is required.');

    await dao!.configure(expected, policy.fingerprint, policy.storage);
    console.log('Shared rate-limit configuration updated. Configure schedules before restarting processing.');
  }
} finally {
  await executor.shutdown();
  await limiterDb?.destroy();
  await db.destroy();
}

function argument(prefix: string): string | undefined {
  return process.argv.find(value => value.startsWith(prefix))?.slice(prefix.length);
}

function validateStoppedTransition(arguments_: string[]): void {
  const stoppedAt = Date.parse(argument('--stopped-at=') ?? '');
  if (!arguments_.includes('--processing-stopped') || !Number.isFinite(stoppedAt) || Date.now() - stoppedAt < 60000) {
    throw new Error('Stop every API/worker, wait a full 60-second window, then provide --processing-stopped and --stopped-at=<ISO time>.');
  }
}
