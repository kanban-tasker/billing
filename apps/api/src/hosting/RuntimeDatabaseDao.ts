import { readdir } from 'node:fs/promises';
import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { TYPES } from '../di/types.js';

@injectable()
export class RuntimeDatabaseDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  async assertCompatible(): Promise<void> {
    const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
    const directory = new URL('../db/migrations/', import.meta.url);
    const files = (await readdir(directory)).filter((name) => name.endsWith(extension));
    const expected = new Set(files.map((name) => name.replace(/\.(ts|js)$/, '')));
    const rows: Array<{ name: string }> = await this.db('knex_migrations').select('name');
    const actual = new Set(rows.map((row) => row.name.replace(/\.(ts|js)$/, '')));
    if (actual.size !== expected.size || [...expected].some((name) => !actual.has(name))) {
      throw new Error(
        'Billing schema is incompatible with this release. Run the explicit migration job before serving.'
      );
    }
  }

  async probe(): Promise<void> {
    await this.db.raw('select 1').timeout(1000);
  }

  poolSnapshot(): { used: number; free: number; pending: number } {
    const pool = this.db.client.pool;
    return { used: pool.numUsed(), free: pool.numFree(), pending: pool.numPendingAcquires() };
  }
}
