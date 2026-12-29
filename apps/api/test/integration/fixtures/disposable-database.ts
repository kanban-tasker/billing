import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import knex, { type Knex } from 'knex';

export async function disposableDatabase(client: 'sqlite' | 'pg', url?: string) {
  let admin: Knex | undefined;
  let schema: string | undefined;
  const migrations = {
    directory: fileURLToPath(new URL('../../../src/db/migrations', import.meta.url)),
    loadExtensions: ['.ts']
  };
  let first: Knex;
  let second: Knex;
  if (client === 'pg') {
    if (!url || !new URL(url).pathname.startsWith('/billing_integrity'))
      throw new Error('Disposable database required.');
    schema = 'acceptance_' + randomUUID().replaceAll('-', '');
    admin = knex({ client: 'pg', connection: url });
    await admin.schema.createSchema(schema);
    first = knex({
      client: 'pg',
      connection: url,
      searchPath: [schema],
      pool: { min: 0, max: 3 },
      migrations: { ...migrations, schemaName: schema }
    });
    second = knex({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 3 } });
  } else {
    first = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      migrations
    });
    second = first;
  }
  const cleanup = async () => {
    await first.destroy();
    if (second !== first) await second.destroy();
    if (admin && schema) {
      await admin.schema.dropSchemaIfExists(schema, true);
      await admin.destroy();
    }
  };
  try {
    await first.migrate.latest();
    return { first, second, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
