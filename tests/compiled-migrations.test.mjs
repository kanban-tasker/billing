import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const migrator = 'apps/api/dist/scripts/migrateDatabase.js';

test('the compiled migration command preserves runtime names and refuses an unknown history', (t) => {
  assert.ok(existsSync(join(root, migrator)), 'Run corepack yarn build first.');
  for (const file of ['.env', 'apps/api/.env']) {
    assert.ok(!existsSync(join(root, file)), 'Use a clean checkout without .env files.');
  }
  const directory = mkdtempSync(join(tmpdir(), 'billing-migrations-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, 'example.sqlite');
  const restored = join(directory, 'restored.sqlite');
  const env = {
    NODE_ENV: 'test',
    BILLING_CONFIG_DIR: directory,
    DATABASE_CLIENT: 'sqlite',
    SQLITE_FILENAME: filename,
    ADMIN_DEV_TOKEN: randomBytes(32).toString('hex'),
    BILLING_LOCAL_TOKEN_SECRET: randomBytes(32).toString('hex')
  };
  function migrate(target) {
    const result = spawnSync(process.execPath, [migrator], {
      cwd: root,
      env: { ...env, SQLITE_FILENAME: target },
      timeout: 60000,
      windowsHide: true
    });
    assert.ifError(result.error);
    return result.status;
  }
  function inspect(target, action) {
    const db = new DatabaseSync(target);
    try {
      return action(db);
    } finally {
      db.close();
    }
  }
  const history = target => inspect(target, db =>
    db.prepare('SELECT name FROM knex_migrations ORDER BY id').all().map(row => row.name)
  );

  // A tsx migration command records .ts filenames, which the built server cannot load on automatic startup.
  assert.equal(migrate(filename), 0);
  const expected = readdirSync(join(root, 'apps/api/src/db/migrations'))
    .filter(name => name.endsWith('.ts')).map(name => name.replace(/\.ts$/, '.js')).sort();
  assert.ok(expected.length > 0);
  assert.deepEqual(history(filename), expected);
  inspect(filename, db => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM billing_products').get().n, 0);
    db.exec("INSERT INTO billing_products(product_code, name) VALUES ('fixture', 'Fixture')");
  });

  copyFileSync(filename, restored);
  for (const target of [filename, restored]) {
    assert.equal(migrate(target), 0);
    assert.deepEqual(history(target), expected);
    assert.equal(inspect(target, db => db.prepare('SELECT name FROM billing_products').get().name), 'Fixture');
  }

  inspect(restored, db => db.prepare("UPDATE knex_migrations SET name = 'unknown.js' WHERE id = 1").run());
  const incompatible = history(restored);
  assert.equal(incompatible[0], 'unknown.js');
  assert.equal(migrate(restored), 1);
  assert.deepEqual(history(restored), incompatible);
  assert.deepEqual(history(filename), expected);
});
