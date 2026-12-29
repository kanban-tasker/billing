import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { LoggerService } from '../../../logging/LoggerService.js';
import { safeErrorMetadata } from '../../../telemetry/SafeTelemetry.js';
import type { BillingSchedule, ScheduleRepository } from '../domain/ScheduleRepository.js';

export interface BillingScheduleOptions {
  rateLimitCleanup?: boolean;
  reconciliation?: { enabled: boolean; intervalMinutes: number };
  checkoutMaintenance?: { enabled: boolean; intervalMinutes: number };
  apple?: { enabled: boolean; intervalMinutes: number };
  googlePlay?: { enabled: boolean; intervalMinutes: number; voidedPurchasesIntervalMinutes: number };
}

@injectable()
export class BillingSchedulerService {
  private timer: NodeJS.Timeout | null = null;
  private activeSweep: Promise<void> | null = null;
  private schedules: BillingSchedule[] = [];

  constructor(
    @inject(TYPES.ScheduleRepository) private readonly repository: ScheduleRepository,
    @inject(TYPES.LoggerService) private readonly logger: LoggerService
  ) {}

  async start(options: BillingScheduleOptions = {}): Promise<void> {
    await this.drain();
    if (this.activeSweep) throw new Error('Cannot restart scheduling while the previous sweep is still draining.');
    this.schedules = definitions(options);
    await this.repository.configure(this.schedules);
    this.timer = setInterval(() => {
      void this.sweep();
    }, 1000);
  }

  async configure(options: BillingScheduleOptions): Promise<void> {
    await this.repository.configure(definitions(options), true);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async drain(timeoutMs = 30_000): Promise<void> {
    this.stop();
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.activeSweep,
        new Promise<void>((resolve) => {
          deadline = setTimeout(resolve, timeoutMs);
        })
      ]);
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  private sweep(): Promise<void> {
    if (this.activeSweep) return this.activeSweep;
    this.activeSweep = this.repository
      .enqueueDue(this.schedules)
      .then(() => undefined)
      .catch((error) => {
        this.logger.error('Billing schedule sweep failed.', {
          workerName: 'billing-scheduler',
          operation: 'enqueue-occurrences',
          outcome: 'failed',
          ...safeErrorMetadata(error)
        });
      })
      .finally(() => {
        this.activeSweep = null;
      });
    return this.activeSweep;
  }
}

function definitions(options: BillingScheduleOptions): BillingSchedule[] {
  return [
    { name: 'rate-limit-cleanup', jobType: 'rate-limits.cleanup', payload: {},
      enabled: options.rateLimitCleanup ?? false, intervalMs: 60000 },
    { name: 'provider-event-recovery', jobType: 'provider-events.sweep', payload: {}, enabled: true, intervalMs: 5000 },
    {
      name: 'account-deletion-recovery',
      jobType: 'account-deletion.sweep',
      payload: {},
      enabled: true,
      intervalMs: 5000
    },
    {
      name: 'review-access-expiry',
      jobType: 'review-access.expire',
      payload: {},
      enabled: true,
      intervalMs: 5 * 60_000
    },
    schedule('reconciliation', 'reconciliation.run', options.reconciliation, { provider: 'stripe' }),
    schedule('checkout-maintenance', 'checkout-maintenance.mark-expired', options.checkoutMaintenance),
    ...(options.apple?.enabled ? [schedule('apple-subscription-reconcile', 'apple.reconcile', options.apple)] : []),
    schedule('google-play-reconcile', 'google-play.reconcile', options.googlePlay),
    schedule('google-play-voided-purchases', 'google-play.voided-purchases', {
      enabled: options.googlePlay?.enabled ?? false,
      intervalMinutes: options.googlePlay?.voidedPurchasesIntervalMinutes ?? 60
    })
  ];
}

function schedule(
  name: string,
  jobType: string,
  options: { enabled: boolean; intervalMinutes: number } | undefined,
  payload: Record<string, unknown> = {}
): BillingSchedule {
  const intervalMs = (options?.intervalMinutes ?? 60) * 60_000;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000) {
    throw new Error(`Invalid schedule interval: ${name}.`);
  }
  return { name, jobType, payload, enabled: options?.enabled ?? false, intervalMs };
}
