// Test-only entrypoint: observe effective configuration, then run the unchanged compiled API.
import process from 'node:process';
import { configService } from '../../../dist/config.js';

process.send?.({ kind: 'cold-read-configuration', values: {
  host: configService.getString('http.host'),
  service: configService.getNumber('rateLimits.service'),
  sourceIp: configService.getNumber('rateLimits.sourceIp'),
  account: configService.getNumber('rateLimits.account'),
  financialPool: configService.getNumber('database.pool.max'),
  financialAcquireMs: configService.getNumber('database.pool.acquireTimeoutMs'),
  limiterPool: configService.getNumber('rateLimits.postgres.poolMax'),
  worker: configService.getBoolean('jobs.queue.workerEnabled'),
  storage: configService.getString('rateLimits.storage'),
  topology: configService.getString('runtime.topology'),
  migrations: configService.getString('runtime.migrations')
} });

await import('../../../dist/index.js');
