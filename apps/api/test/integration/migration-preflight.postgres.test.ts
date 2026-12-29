import { expect } from 'chai';
import { MigrationDatabaseDao } from '../../src/hosting/MigrationDatabaseDao.js';
import { AzureMigrationProcess } from '../../src/hosting/AzureMigrationProcess.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

const url = process.env.INTEGRITY_DATABASE_URL;

(url ? describe : describe.skip)('Private migration preflight PostgreSQL', function () {
  this.timeout(30_000);

  it('reads an existing catalog without changing the schema, migration lock or data', async () => {
    const fixture = await disposableDatabase('pg', url);
    try {
      const catalog = await fixture.first('knex_migrations').orderBy('id');
      const lock = await fixture.first('knex_migrations_lock').orderBy('index');
      const accounts = await fixture.first('billing_accounts').count('* as count');
      await new MigrationDatabaseDao(fixture.first).preflight();
      expect(await fixture.first('knex_migrations').orderBy('id')).to.deep.equal(catalog);
      expect(await fixture.first('knex_migrations_lock').orderBy('index')).to.deep.equal(lock);
      expect(await fixture.first('billing_accounts').count('* as count')).to.deep.equal(accounts);
    } finally {
      await fixture.cleanup();
    }
  });

  it('closes its actual PostgreSQL pool after preflight and migration compatibility checks', async () => {
    const fixture = await disposableDatabase('pg', url);
    try {
      const catalog = await fixture.first('knex_migrations').orderBy('id');
      const accounts = await fixture.first('billing_accounts').count('* as count');
      const migration = new MigrationDatabaseDao(fixture.first);
      await migration.preflight();
      await migration.apply();
      await new AzureMigrationProcess().closeDatabase(fixture.first);
      expect(fixture.first.client.pool).to.equal(undefined);
      expect(await fixture.second('knex_migrations').orderBy('id')).to.deep.equal(catalog);
      expect(await fixture.second('billing_accounts').count('* as count')).to.deep.equal(accounts);
    } finally { await fixture.cleanup(); }
  });

  it('allows an empty catalog without initializing it and rejects database write attempts in its transaction', async () => {
    const fixture = await disposableDatabase('pg', url);
    try {
      await fixture.first.schema.dropTable('knex_migrations');
      await new MigrationDatabaseDao(fixture.first).preflight();
      expect(await fixture.first.schema.hasTable('knex_migrations')).to.equal(false);
      const [result] = await Promise.allSettled([fixture.first.transaction(async transaction => {
        await transaction.raw('CREATE TABLE forbidden_preflight_write (id integer)');
      }, { readOnly: true })]);
      expect(result?.status).to.equal('rejected');
      if (result?.status === 'rejected') expect(result.reason.code).to.equal('25006');
      expect(await fixture.first.schema.hasTable('forbidden_preflight_write')).to.equal(false);
    } finally {
      await fixture.cleanup();
    }
  });
});
