import knex, { type Knex } from 'knex';
import { rateLimitApplicationName } from '../../../src/db/RateLimitDatabase.js';

type Wait = { pid: number; wait_event_type: string; wait_event: string; blocking_pids: number[] };
export type LockSampleSummary = { polls: number; failedPolls: number; waitingRows: number; droppedSamples: number; samples: Wait[] };

export function createLoadDiagnosticsDatabase(url: string): Knex {
  const connection = new URL(url);
  const options = connection.searchParams.getAll('options').at(-1) || process.env.PGOPTIONS || '';
  connection.searchParams.set('options', options + ' -c statement_timeout=250 -c lock_timeout=100');
  connection.searchParams.set('application_name', 'billing-load-lock-sampler');
  connection.searchParams.set('statement_timeout', '250');
  connection.searchParams.set('lock_timeout', '100');
  return knex({ client: 'pg', connection: connection.toString(), pool: { min: 0, max: 1 },
    acquireConnectionTimeout: 250, log: { warn() {}, error() {}, debug() {}, deprecate() {} } });
}

export class LoadLockSampler {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: Promise<void> | undefined;
  private stopped = true;
  private readonly result: LockSampleSummary = { polls: 0, failedPolls: 0, waitingRows: 0, droppedSamples: 0, samples: [] };

  constructor(private readonly database: Knex, private readonly namespace: string) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(0);
  }

  summary(): LockSampleSummary {
    return { ...this.result, samples: this.result.samples.map(row => ({ ...row, blocking_pids: [...row.blocking_pids] })) };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.pending;
    await this.database.destroy();
  }

  private schedule(milliseconds: number): void {
    this.timer = setTimeout(() => {
      this.pending = this.poll().finally(() => {
        if (!this.stopped) this.schedule(200);
      });
    }, milliseconds);
  }

  private async poll(): Promise<void> {
    this.result.polls++;
    try {
      const result = await this.database.raw<{ rows: Wait[] }>(
        `SELECT pid, wait_event_type, wait_event, pg_blocking_pids(pid) AS blocking_pids
         FROM pg_stat_activity WHERE datname = current_database()
           AND application_name IN (?, ?) AND state = 'active' AND wait_event IS NOT NULL
         ORDER BY pid LIMIT 64`, [this.namespace, rateLimitApplicationName(this.namespace)]);
      this.result.waitingRows += result.rows.length;
      for (const row of result.rows) this.retain(row);
    } catch {
      this.result.failedPolls++;
    }
  }

  private retain(row: Wait): void {
    const safe = { pid: Number(row.pid), wait_event_type: row.wait_event_type,
      wait_event: row.wait_event, blocking_pids: row.blocking_pids.slice(0, 64).map(Number) };
    // Keep at most 64 samples, prioritizing actual blockers over benign I/O waits.
    if (this.result.samples.length < 64) {
      this.result.samples.push(safe);
      return;
    }
    this.result.droppedSamples++;
    const replace = this.result.samples.findIndex(sample => sample.blocking_pids.length === 0);
    if (safe.blocking_pids.length > 0 && replace >= 0) this.result.samples[replace] = safe;
  }
}
