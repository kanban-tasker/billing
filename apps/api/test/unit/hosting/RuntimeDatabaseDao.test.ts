import { expect } from 'chai';
import { readdir } from 'node:fs/promises';
import knex, { type Knex } from 'knex';
import { RuntimeDatabaseDao } from '../../../src/hosting/RuntimeDatabaseDao.js';

describe('RuntimeDatabaseDao', () => {
  let db: Knex;
  beforeEach(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('knex_migrations', (table) => table.string('name'));
  });
  afterEach(async () => db.destroy());

  describe('assertCompatible', () => {
    it('accepts the same complete migration set across source and compiled extensions', async () => {
      const files = await readdir(new URL('../../../src/db/migrations/', import.meta.url));
      const rows = files.filter((name) => name.endsWith('.ts')).map((name) => ({ name: name.replace(/\.ts$/, '.js') }));
      await db('knex_migrations').insert(rows);
      await new RuntimeDatabaseDao(db).assertCompatible();
      expect(await db('knex_migrations').select('name')).to.have.deep.members(rows);
    });

    it('rejects missing migrations and unknown newer schema', async () => {
      const dao = new RuntimeDatabaseDao(db);
      expect((await Promise.allSettled([dao.assertCompatible()]))[0]?.status).to.equal('rejected');
      await db('knex_migrations').insert({ name: 'future-schema.js' });
      expect((await Promise.allSettled([dao.assertCompatible()]))[0]?.status).to.equal('rejected');
    });
  });
});
