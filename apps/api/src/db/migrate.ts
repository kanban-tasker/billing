import { db } from './knex.js';

try {
  const [, migrations] = await db.migrate.latest();
  if (migrations.length === 0) {
    console.log('Billing database is already up to date.');
  } else {
    console.log(`Applied billing migrations: ${migrations.join(', ')}`);
  }
} finally {
  await db.destroy();
}
