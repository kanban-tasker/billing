import { createHash } from 'node:crypto';
import { inject, injectable } from 'inversify';
import type { Knex } from 'knex';
import { TYPES } from '../../../../di/types.js';
import { JobDao } from '../../../jobs/infrastructure/persistence/JobDao.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import type { BillingSchedule } from '../../domain/ScheduleRepository.js';

const TABLE = 'billing_schedules';

@injectable()
export class ScheduleDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  async configure(queue: string, schedules: readonly BillingSchedule[], replace: boolean): Promise<void> {
    await this.db.transaction(async transaction => {
      const now = await new WorkLeaseDao(transaction).now();

      for (const schedule of schedules) {
        const key = scheduleKey(queue, schedule.name);
        const desired = {
          configuration_hash: fingerprint(schedule),
          enabled: schedule.enabled,
          interval_ms: schedule.intervalMs,
          next_due_at: new Date(now.getTime() + schedule.intervalMs),
          updated_at: now
        };

        await transaction(TABLE).insert({ schedule_key: key, ...desired })
          .onConflict('schedule_key').ignore();

        const query = transaction(TABLE).where({ schedule_key: key });
        if (transaction.client.config.client === 'pg') query.forUpdate();
        const current = await query.first();

        if (current.configuration_hash === desired.configuration_hash) continue;
        if (!replace) throw new Error(`Schedule configuration differs: ${schedule.name}. Run the schedule configuration command while processing is stopped.`);

        await transaction(TABLE).where({ schedule_key: key }).update(desired);
      }
    });
  }

  async enqueueDue(queue: string, schedules: readonly BillingSchedule[]): Promise<number> {
    let created = 0;

    for (const schedule of schedules) {
      if (!schedule.enabled) continue;
      created += await this.enqueueOccurrence(queue, schedule);
    }

    return created;
  }

  private async enqueueOccurrence(queue: string, schedule: BillingSchedule): Promise<number> {
    const attempt = (transaction: Knex.Transaction) => this.writeOccurrence(transaction, queue, schedule);
    if (this.db.client.config.client !== 'better-sqlite3') return this.db.transaction(attempt);

    // Both the API and a separate worker can see the same due row. SQLite cannot
    // upgrade a stale read snapshot to a writer. Retry once from a new snapshot,
    // only when the transaction body failed and Knex propagated that same error
    // after rollback. Never retry a commit/rollback error or an entire sweep.
    let busy: unknown;
    try {
      return await this.db.transaction(async transaction => {
        try {
          return await attempt(transaction);
        } catch (error) {
          const code = (error as { code?: string } | null)?.code;
          if (code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT') busy = error;
          throw error;
        }
      });
    } catch (error) {
      if (!busy || error !== busy) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
      return this.db.transaction(attempt);
    }
  }

  private async writeOccurrence(transaction: Knex.Transaction, queue: string, schedule: BillingSchedule): Promise<number> {
    const key = scheduleKey(queue, schedule.name);
    const now = await new WorkLeaseDao(transaction).now();
    const query = transaction(TABLE).where({ schedule_key: key });
    if (transaction.client.config.client === 'pg') query.forUpdate().skipLocked();
    const row = await query.first();

    if (!row) return 0;
    if (row.configuration_hash !== fingerprint(schedule)) {
      throw new Error(`Schedule configuration changed: ${schedule.name}. Restart with the configured revision.`);
    }
    const dueAt = dateFrom(row.next_due_at);
    if (!row.enabled || dueAt > now) return 0;
    if (await this.hasActiveOccurrence(transaction, row.last_job_id)) return 0;

    const jobId = `schedule:${key}:${dueAt.toISOString()}`;
    await new JobDao(transaction).enqueue(queue, {
      jobId,
      jobType: schedule.jobType,
      payload: schedule.payload,
      runAfter: now
    });
    await transaction(TABLE).where({ schedule_key: key }).update({
      last_job_id: jobId,
      next_due_at: new Date(now.getTime() + schedule.intervalMs),
      updated_at: now
    });
    return 1;
  }

  private async hasActiveOccurrence(transaction: Knex.Transaction, jobId: unknown): Promise<boolean> {
    if (!jobId) return false;
    const row = await transaction('billing_jobs').where({ job_id: String(jobId) })
      .whereIn('status', ['queued', 'processing']).first('id');
    return Boolean(row);
  }
}

function scheduleKey(queue: string, name: string): string {
  return createHash('sha256').update(JSON.stringify([queue, name])).digest('hex');
}

function fingerprint(schedule: BillingSchedule): string {
  return createHash('sha256').update(JSON.stringify(schedule)).digest('hex');
}

function dateFrom(value: Date | number | string): Date {
  return value instanceof Date ? value : new Date(value);
}
