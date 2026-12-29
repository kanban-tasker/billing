import type { Knex } from 'knex';
import { RuntimeDatabaseDao } from './RuntimeDatabaseDao.js';

/** Deployment-only database access, separate from API/worker startup. */
export class MigrationDatabaseDao {
  constructor(private readonly db: Knex) {}

  async apply(): Promise<void> {
    await this.db.migrate.latest();
    await new RuntimeDatabaseDao(this.db).assertCompatible();
  }

  async preflight(): Promise<void> {
    await this.db.transaction(async transaction => {
      await transaction.raw('SET LOCAL statement_timeout = 5000');
      const mode = await transaction.raw('SHOW transaction_read_only');
      if (mode.rows[0]?.transaction_read_only !== 'on') {
        throw new Error('Migration preflight requires a read-only transaction.');
      }

      const catalog = await transaction.raw("SELECT to_regclass('knex_migrations') AS relation");
      // An empty database is valid before its first migration. Do not call Knex's
      // migration listing APIs: those can initialize the catalog as a side effect.
      if (catalog.rows[0]?.relation) {
        await transaction('knex_migrations').select('name');
      }
    }, { readOnly: true });
  }
}
