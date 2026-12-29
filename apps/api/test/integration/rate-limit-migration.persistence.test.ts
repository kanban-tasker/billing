import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import knex from 'knex';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { RuntimeDatabaseDao } from '../../src/hosting/RuntimeDatabaseDao.js';
import { up, down } from '../../src/db/migrations/20261014000100_postgres_rate_limit_operations.js';
import { PostgresRateLimitDao } from '../../src/http/limiting/PostgresRateLimitDao.js';
import { PostgresRateLimitExecutor } from '../../src/http/limiting/PostgresRateLimitExecutor.js';

describe('PostgreSQL limiter migration SQLite compatibility', () => {
  it('records the migration without PostgreSQL tables and preserves the exact schema catalog guard', async () => {
    const fixture = await disposableDatabase('sqlite');
    try {
      expect(await fixture.first.schema.hasTable('rate_limit_counters')).to.equal(false);
      expect(await fixture.first('knex_migrations').where('name', 'like', '20261012000100_postgres_rate_limits%'))
        .to.have.length(1);
      expect(await fixture.first('knex_migrations').where('name', 'like', '20261014000100_postgres_rate_limit_operations%'))
        .to.have.length(1);
      await new RuntimeDatabaseDao(fixture.first).assertCompatible();
    } finally {
      await fixture.cleanup();
    }
  });
});

const url = process.env.INTEGRITY_DATABASE_URL;

(url ? describe : describe.skip)('PostgreSQL limiter server-operation migrations', function () {
  this.timeout(15000);

  it('upgrades and removes only its routines in the current schema while preserving counter data', async () => {
    const fixture = await disposableDatabase('pg', url);
    const executor = new PostgresRateLimitExecutor();
    const dao = new PostgresRateLimitDao(fixture.first, executor, 'migration');

    try {
      await dao.prepare();
      await fixture.first('rate_limit_partitions').update({ damaged: false,
        recovery_until: fixture.first.raw("clock_timestamp() - interval '1 second'") });
      await dao.increment('account', 'a'.repeat(64), 60000);
      const before = await fixture.first('rate_limit_counters');

      await down(fixture.first);
      expect(await fixture.first('rate_limit_counters')).to.deep.equal(before);
      expect((await Promise.allSettled([dao.increment('account', 'b'.repeat(64), 60000)]))[0]?.status).to.equal('rejected');
      await up(fixture.first);

      expect(await fixture.first('rate_limit_counters')).to.deep.equal(before);
      expect((await dao.increment('account', 'a'.repeat(64), 60000)).totalHits).to.equal(2);
      expect((await dao.increment('account', 'b'.repeat(64), 60000)).totalHits).to.equal(1);
    } finally {
      await executor.shutdown();
      await fixture.cleanup();
    }
  });

  it('delivers runtime execution through existing migrator default privileges without PUBLIC or manual post-migration grants', async () => {
    const fixture = await disposableDatabase('pg', url);
    const schema = (fixture.first.client.config.searchPath as string[])[0]!;
    const marker = randomUUID().replaceAll('-', '');
    const migrator = 'migrator_' + marker;
    const runtime = 'runtime_' + marker;
    const connection = (role: string) => {
      const value = new URL(url!);
      value.searchParams.set('options', '-c role=' + role);
      return knex({ client: 'pg', connection: value.toString(), searchPath: [schema], pool: { min: 0, max: 1 } });
    };
    const executor = new PostgresRateLimitExecutor();
    let migrationDatabase: ReturnType<typeof knex> | undefined;
    let runtimeDatabase: ReturnType<typeof knex> | undefined;

    try {
      await fixture.first.raw('CREATE ROLE ?? NOLOGIN', [migrator]);
      await fixture.first.raw('CREATE ROLE ?? NOLOGIN', [runtime]);
      await fixture.first.raw('GRANT USAGE, CREATE ON SCHEMA ?? TO ??', [schema, migrator]);
      await fixture.first.raw('GRANT USAGE ON SCHEMA ?? TO ??', [schema, runtime]);
      await fixture.first.raw('GRANT SELECT, INSERT ON TABLE ??.runtime_shared_state TO ??', [schema, runtime]);
      for (const table of ['rate_limit_partitions', 'rate_limit_counters']) {
        await fixture.first.raw('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ??.?? TO ??', [schema, table, runtime]);
      }
      await fixture.first.raw('ALTER DEFAULT PRIVILEGES FOR ROLE ?? GRANT EXECUTE ON FUNCTIONS TO ??', [migrator, runtime]);

      await down(fixture.first);
      migrationDatabase = connection(migrator);
      await up(migrationDatabase);
      runtimeDatabase = connection(runtime);
      const dao = new PostgresRateLimitDao(runtimeDatabase, executor, 'migration-defaults');
      await dao.register('a'.repeat(64), 'postgres');
      await dao.prepare();
      await fixture.first('rate_limit_partitions').update({ damaged: false,
        recovery_until: fixture.first.raw("clock_timestamp() - interval '1 second'") });

      await dao.probe('a'.repeat(64));
      expect((await dao.increment('account', 'a'.repeat(64), 60000)).totalHits).to.equal(1);
      await dao.resetKey('account', 'a'.repeat(64));
      expect(await dao.cleanup('account')).to.equal(0);
      const acl = await fixture.first.raw(`SELECT count(*)::integer AS public_execute
        FROM pg_proc AS routine JOIN pg_namespace AS namespace ON namespace.oid = routine.pronamespace
        CROSS JOIN LATERAL aclexplode(routine.proacl) AS rights
        WHERE namespace.nspname = ? AND routine.proname LIKE 'billing_rate_limit_%'
          AND rights.grantee = 0 AND rights.privilege_type = 'EXECUTE'`, [schema]);
      expect(acl.rows[0].public_execute).to.equal(0);
      expect((await runtimeDatabase.raw('SELECT pg_has_role(current_user, ?, \'MEMBER\') AS inherited', [migrator])).rows[0].inherited)
        .to.equal(false);
    } finally {
      await executor.shutdown();
      await migrationDatabase?.destroy();
      await runtimeDatabase?.destroy();
      await down(fixture.first);
      await fixture.first.raw('ALTER DEFAULT PRIVILEGES FOR ROLE ?? REVOKE EXECUTE ON FUNCTIONS FROM ??', [migrator, runtime]);
      await fixture.first.raw('REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA ?? FROM ??', [schema, runtime]);
      await fixture.first.raw('REVOKE ALL PRIVILEGES ON SCHEMA ?? FROM ??, ??', [schema, migrator, runtime]);
      await fixture.first.raw('DROP ROLE ??, ??', [migrator, runtime]);
      await fixture.cleanup();
    }
  });
});
