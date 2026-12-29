import { configService } from '../../../config.js';
import type { BillingScheduleOptions } from '../application/BillingSchedulerService.js';

export function readScheduleOptions(): BillingScheduleOptions {
  return {
    rateLimitCleanup: configService.getString('rateLimits.storage') === 'postgres',
    reconciliation: {
      enabled: configService.getOptionalBoolean('billing.jobs.reconciliation.enabled') ?? false,
      intervalMinutes: configService.getOptionalNumber('billing.jobs.reconciliation.intervalMinutes') ?? 60
    },
    checkoutMaintenance: {
      enabled: configService.getOptionalBoolean('billing.jobs.checkoutMaintenance.enabled') ?? false,
      intervalMinutes: configService.getOptionalNumber('billing.jobs.checkoutMaintenance.intervalMinutes') ?? 15
    },
    apple: {
      enabled: configService.getBoolean('apple.enabled') && configService.getBoolean('apple.reconciliation.enabled'),
      intervalMinutes: configService.getNumber('apple.reconciliation.intervalMinutes')
    },
    googlePlay: {
      enabled: configService.getBoolean('googlePlay.enabled') && configService.getBoolean('googlePlay.reconciliation.enabled'),
      intervalMinutes: configService.getNumber('googlePlay.reconciliation.intervalMinutes'),
      voidedPurchasesIntervalMinutes: configService.getNumber('googlePlay.reconciliation.voidedPurchasesIntervalMinutes')
    }
  };
}
