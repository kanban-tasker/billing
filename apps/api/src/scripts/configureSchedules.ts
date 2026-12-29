import { db } from '../db/knex.js';
import { container } from '../di/inversify.config.js';
import { TYPES } from '../di/types.js';
import type { BillingSchedulerService } from '../modules/scheduler/application/BillingSchedulerService.js';
import { readScheduleOptions } from '../modules/scheduler/infrastructure/ScheduleConfiguration.js';

if (!process.argv.includes('--processing-stopped')) {
  throw new Error('Stop API/worker processing, then pass --processing-stopped to explicitly update schedule configuration.');
}

try {
  await container.get<BillingSchedulerService>(TYPES.BillingSchedulerService).configure(readScheduleOptions());
  console.log('Persisted schedule configuration updated.');
} finally {
  await db.destroy();
}
