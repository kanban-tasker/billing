import { db } from './knex.js';

try {
  const [, migrations] = await db.migrate.rollback(undefined, false);
  if (migrations.length === 0) {
    console.log('No billing migrations were rolled back.');
  } else {
    console.log(`Rolled back billing migrations: ${migrations.join(', ')}`);
  }
} finally {
  await db.destroy();
}
