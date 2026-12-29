import { db } from '../db/knex.js';
import { MigrationDatabaseDao } from '../hosting/MigrationDatabaseDao.js';

try {
  await new MigrationDatabaseDao(db).apply();
  console.log('Billing migrations completed and schema compatibility verified.');
} finally {
  await db.destroy();
}
