import type { Knex } from 'knex';

/** Finite deployment CLI lifecycle; never used by an API or worker process. */
export class AzureMigrationProcess {
  private databaseClosed = false;

  constructor(private readonly expiresAt = process.env.BILLING_MIGRATION_EXPIRES_AT) {}

  async closeDatabase(database: Pick<Knex, 'destroy'>): Promise<void> {
    this.databaseClosed = false;
    await this.withBudget(() => database.destroy(), 30_000, 1000);
    this.databaseClosed = true;
    console.log(JSON.stringify({ event: 'private-billing-migration-database-closed' }));
  }

  async finish(exitCode: 0 | 1): Promise<never> {
    let result = exitCode === 0 && !this.databaseClosed ? 1 : exitCode;
    try {
      const stream = result === 0 ? process.stdout : process.stderr;
      const record = JSON.stringify({ event: 'private-billing-migration-process-complete',
        outcome: result === 0 ? 'success' : 'failed' });
      await this.withBudget(() => new Promise<void>((resolve, reject) => {
        stream.write(`${record}\n`, error => error ? reject(error) : resolve());
      }), 1000);
    } catch { result = 1; }
    // All intended work and owned database cleanup have settled. SDK housekeeping
    // must not keep this one-shot deployment process alive after its final flush.
    process.exit(result);
  }

  private async withBudget<T>(work: () => Promise<T>, maximumMs: number, reserveMs = 0): Promise<T> {
    const remaining = this.expiresAt === undefined ? maximumMs : Date.parse(this.expiresAt) - Date.now() - reserveMs;
    const milliseconds = Math.min(maximumMs, remaining);
    if (!Number.isFinite(milliseconds) || milliseconds <= 0) throw new Error('Private migration cleanup deadline elapsed.');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Private migration cleanup deadline elapsed.')), milliseconds);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }
}
