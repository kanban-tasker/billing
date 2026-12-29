import fs from 'node:fs';
import path from 'node:path';
import type { Knex } from 'knex';
import knex from 'knex';
import { configService } from '../config.js';
import { AzureMigrationFailure } from '../hosting/AzureMigrationFailure.js';
import { DatabaseStageTiming } from '../telemetry/DatabaseStageTiming.js';

const repoRoot = path.resolve(import.meta.dirname, '../../../..');

function resolveMigrationLoadExtension(): '.ts' | '.js' {
  return import.meta.url.endsWith('.ts') ? '.ts' : '.js';
}

export function createKnexConfig(): Knex.Config {
  const migrationLoadExtension = resolveMigrationLoadExtension();
  const migrations = {
    directory: path.resolve(import.meta.dirname, 'migrations'),
    extension: migrationLoadExtension.slice(1),
    loadExtensions: [migrationLoadExtension]
  };
  const log = process.env.BILLING_PRIVATE_AZURE_MIGRATION === 'true' ? AzureMigrationFailure.logging() : undefined;

  const databaseClient = configService.getString('database.client');
  if (databaseClient === 'pg') {
    const databaseUrl = configService.getOptionalString('database.postgres.connectionString');
    if (!databaseUrl) {
      throw new Error('database.postgres.connectionString is required when database.client=pg.');
    }

    const connection: Record<string, unknown> = {
      connectionString: databaseUrl
    };
    if (configService.getBoolean('database.postgres.ssl.enabled')) {
      connection.ssl = { rejectUnauthorized: configService.getBoolean('database.postgres.ssl.rejectUnauthorized') };
    }

    return {
      client: 'pg',
      connection,
      pool: { min: configService.getNumber('database.pool.min'), max: configService.getNumber('database.pool.max') },
      acquireConnectionTimeout: configService.getNumber('database.pool.acquireTimeoutMs'),
      ...(log ? { log } : {}),
      migrations
    };
  }

  const sqliteFilename = configService.getString('database.sqlite.filename');
  const filename = sqliteFilename === ':memory:' ? ':memory:' : path.resolve(repoRoot, sqliteFilename);
  if (filename !== ':memory:') {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
  }

  return {
    client: 'better-sqlite3',
    connection: { filename },
    useNullAsDefault: true,
    ...(log ? { log } : {}),
    migrations
  };
}

export function createDb(): Knex {
  const database = knex(createKnexConfig());
  new DatabaseStageTiming(database, 'financial');
  return database;
}

export const db = createDb();

export function jsonColumn(table: Knex.CreateTableBuilder, name: string): Knex.ColumnBuilder {
  return configService.getString('database.client') === 'pg' ? table.jsonb(name) : table.text(name);
}

export function stringifyJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string') return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export async function insertAndReturnId(db: Knex, tableName: string, row: Record<string, unknown>): Promise<number> {
  const query = db(tableName).insert(row);
  const [result] = db.client.config.client === 'pg' ? await query.returning('id') : await query;
  const id = typeof result === 'object' && result !== null ? (result as { id?: number | string }).id : result;
  if (id === undefined || id === null) {
    throw new Error(`Insert into ${tableName} did not return an id.`);
  }
  return Number(id);
}
