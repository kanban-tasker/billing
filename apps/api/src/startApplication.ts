import type { ProviderOperationService } from './modules/providers/application/ProviderOperationService.js';
import type { RuntimeDatabaseDao } from './hosting/RuntimeDatabaseDao.js';
import { rateLimitRuntime } from './http/limiting/RateLimitStorage.js';
import { readScheduleOptions } from './modules/scheduler/infrastructure/ScheduleConfiguration.js';
import type { StagingAcceptanceFaults } from './modules/acceptance/infrastructure/StagingAcceptanceFaults.js';
import type { ProviderEventProcessor } from './modules/webhooks/application/ProviderEventProcessor.js';
import { drainState } from './hosting/DrainState.js';
import { configService } from './config.js';
import { createApp } from './app.js';
import { db } from './db/knex.js';
import { container } from './di/inversify.config.js';
import { TYPES } from './di/types.js';
import type { BillingSchedulerService } from './modules/scheduler/application/BillingSchedulerService.js';
import type { BillingJobWorkerService } from './modules/jobs/application/BillingJobWorkerService.js';
import { isActiveHostingMode, shouldRunStartupMigrations } from './hosting/HostingMode.js';
import type { LoggerService } from './logging/LoggerService.js';
import { validateGooglePlayAuthority } from './modules/google-play/infrastructure/publisher/GooglePlayAuthorityReadiness.js';
import { shutdownTelemetry } from './telemetry/instrumentation.js';
import { StartupStageDiagnostics } from './telemetry/StartupStageDiagnostics.js';

const startup = new StartupStageDiagnostics();
startup.compositionReady();
if (container.isBound(TYPES.StagingAcceptanceFaults)) {
  await container.get<StagingAcceptanceFaults>(TYPES.StagingAcceptanceFaults).prepare();
}
const host = configService.getOptionalString('http.host');
if (configService.getString('admin.authMode') === 'local-dev' &&
    (host !== '127.0.0.1' || configService.getString('nodeEnv') === 'production' ||
     configService.getString('admin.devToken') === 'dev-admin-token' ||
     configService.getString('admin.devToken').trim().length < 24)) {
  throw new Error('Local admin requires Development loopback and an independent ADMIN_DEV_TOKEN.');
}
if (configService.getString('auth.local.tokenSecret') === 'dev-only-change-me') {
  throw new Error('Provide an independent BILLING_LOCAL_TOKEN_SECRET before starting the API.');
}
const activeHosting = isActiveHostingMode(configService);
if (shouldRunStartupMigrations(configService)) {
  await startup.measureAsync('migration', () => db.migrate.latest());
}

await startup.measureAsync('database-compatibility', () =>
  container.get<RuntimeDatabaseDao>(TYPES.RuntimeDatabaseDao).assertCompatible());

const logger = container.get<LoggerService>(TYPES.LoggerService);
await startup.measureAsync('google-play-authority', () => validateGooglePlayAuthority({ logger }));

await startup.measureAsync('rate-limits', () => rateLimitRuntime.start());
const app = createApp();
const scheduler = container.get<BillingSchedulerService>(TYPES.BillingSchedulerService);
const jobWorker = container.get<BillingJobWorkerService>(TYPES.BillingJobWorkerService);
if (activeHosting)
  await startup.measureAsync('scheduler', () => scheduler.start(readScheduleOptions()));
if (activeHosting && configService.getBoolean('jobs.queue.workerEnabled')) {
  jobWorker.start({
    pollIntervalMs: configService.getNumber('jobs.queue.pollIntervalMs'),
    concurrency: configService.getNumber('jobs.queue.concurrency'),
    leaseRenewalMs: configService.getNumber('jobs.queue.leaseRenewalMs'),
    retryBackoffMs: configService.getNumber('jobs.queue.retryBackoffMs')
  });
}
const port = configService.getNumber('http.port');
const finishListening = startup.start('http-listening');
const server = app.listen({ port, ...(host ? { host } : {}) }, (error?: Error) => {
  if (error) {
    finishListening('failed');
    const code = (error as NodeJS.ErrnoException).code;
    console.error(JSON.stringify({ event: 'billing-http-listen-failed',
      code: code && ['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL'].includes(code) ? code : 'unknown' }));
    // Express 5 routes bind errors to this callback. Drain already-started
    // workers using the existing bounded shutdown before exiting unsuccessfully.
    void shutdown().then(() => process.exit(1), () => process.exit(1));
    return;
  }
  finishListening('completed');
  console.log(`Billing API listening on http://localhost:${port}`);
});

let shutdownStarted = false;
async function shutdown(): Promise<void> {
  if (shutdownStarted)
    return;

  shutdownStarted = true;

  const stopDeadline = setTimeout(() => process.exit(1), 35_000);

  stopDeadline.unref();
  drainState.draining = true;
  scheduler.stop();

  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  let timer: NodeJS.Timeout | undefined;

  await Promise.all([
    scheduler.drain(),
    jobWorker.drain(),
    Promise.race([
      closed,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          server.closeAllConnections();
          resolve();
        }, 30_000);
      })
    ])
  ]);

  if (timer)
    clearTimeout(timer);

  container.get<ProviderEventProcessor>(TYPES.ProviderEventProcessor).abort();
  container.get<ProviderOperationService>(TYPES.ProviderOperationService).abort();
  await rateLimitRuntime.shutdown();
  await db.destroy();
  await shutdownTelemetry();
}

process.on('SIGTERM', () => {
  if (!shutdownStarted)
    void shutdown().then(() => process.exit(0));
});
process.on('SIGINT', () => {
  if (!shutdownStarted)
    void shutdown().then(() => process.exit(0));
});
