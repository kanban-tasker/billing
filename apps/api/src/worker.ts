import { readScheduleOptions } from './modules/scheduler/infrastructure/ScheduleConfiguration.js';
import { rateLimitRuntime } from './http/limiting/RateLimitStorage.js';
import type { BillingSchedulerService } from './modules/scheduler/application/BillingSchedulerService.js';
import type { ProviderOperationService } from './modules/providers/application/ProviderOperationService.js';
import type { RuntimeDatabaseDao } from './hosting/RuntimeDatabaseDao.js';
import type { StagingAcceptanceFaults } from './modules/acceptance/infrastructure/StagingAcceptanceFaults.js';
import type { ProviderEventProcessor } from './modules/webhooks/application/ProviderEventProcessor.js';
import { configService } from './config.js';
import { db } from './db/knex.js';
import { container } from './di/inversify.config.js';
import { TYPES } from './di/types.js';
import type { BillingJobWorkerService } from './modules/jobs/application/BillingJobWorkerService.js';
import { isActiveHostingMode, shouldRunStartupMigrations } from './hosting/HostingMode.js';
import { startTelemetry, shutdownTelemetry } from './telemetry/instrumentation.js';

if (!isActiveHostingMode(configService)) {
  console.log('Billing job worker is disabled because hosting mode is passive.');
  await new Promise<void>((resolve) => {
    process.once('SIGTERM', resolve);
    process.once('SIGINT', resolve);
  });
} else {
  await startTelemetry();
  if (container.isBound(TYPES.StagingAcceptanceFaults)) {
    await container.get<StagingAcceptanceFaults>(TYPES.StagingAcceptanceFaults).prepare();
  }
  if (shouldRunStartupMigrations(configService)) await db.migrate.latest();
  await container.get<RuntimeDatabaseDao>(TYPES.RuntimeDatabaseDao).assertCompatible();
  await rateLimitRuntime.start();

  const scheduler = container.get<BillingSchedulerService>(TYPES.BillingSchedulerService);
  await scheduler.start(readScheduleOptions());
  const worker = container.get<BillingJobWorkerService>(TYPES.BillingJobWorkerService);
  worker.start({
    pollIntervalMs: configService.getNumber('jobs.queue.pollIntervalMs'),
    concurrency: configService.getNumber('jobs.queue.concurrency'),
    leaseRenewalMs: configService.getNumber('jobs.queue.leaseRenewalMs'),
    retryBackoffMs: configService.getNumber('jobs.queue.retryBackoffMs')
  });

  console.log(`Billing job worker started with ${configService.getString('jobs.queue.provider')} queue.`);

  let stopping = false;
  async function shutdown(): Promise<void> {
    if (stopping) return;
    stopping = true;
    const stopDeadline = setTimeout(() => process.exit(1), 35_000);
    stopDeadline.unref();
    await Promise.all([scheduler.drain(), worker.drain()]);
    container.get<ProviderEventProcessor>(TYPES.ProviderEventProcessor).abort();
    container.get<ProviderOperationService>(TYPES.ProviderOperationService).abort();
    await rateLimitRuntime.shutdown();
    await db.destroy();
    await shutdownTelemetry();
  }

  process.on('SIGTERM', () => {
    if (!stopping) void shutdown().then(() => process.exit(0));
  });
  process.on('SIGINT', () => {
    if (!stopping) void shutdown().then(() => process.exit(0));
  });
}
