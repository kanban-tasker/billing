import { expect } from 'chai';
import type { Knex } from 'knex';
import { AccountDeletionDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDeletionDao.js';
import { AccountDeletionQueueDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDeletionQueueDao.js';
import { createDeletionTestDatabase } from './AccountDeletionTestDatabase.js';

describe('AccountDeletionQueueDao', () => {
  let db: Knex;

  const input = {
    productCode: 'test',
    accountId: 'one',
    accountType: 'user',
    operationId: 'delete-one',
    fingerprint: 'a'.repeat(64)
  };

  beforeEach(async () => { db = await createDeletionTestDatabase(); });

  afterEach(async () => { await db.destroy(); });

  describe('recoverDue', () => {
    it('atomically accepts exactly one durable job and does not churn healthy queued work', async () => {
      const operations = new AccountDeletionDao(db);

      await operations.accept(input);
      await operations.accept(input);

      const jobs = await db('billing_jobs');

      expect(jobs).have.length(1);
      expect(jobs[0]).include({
        job_id: 'account-deletion:delete-one',
        job_type: 'account-deletion.recover',
        attempts: 0,
        max_attempts: 5
      });
      expect(await new AccountDeletionQueueDao(db).recoverDue(100)).equal(0);
      expect(await db('billing_jobs')).have.length(1);
    });

    it('recovers only an abandoned due dispatch and preserves its accepted identity', async () => {
      await new AccountDeletionDao(db).accept(input);
      await db('billing_jobs').delete();

      expect(await new AccountDeletionQueueDao(db).recoverDue(100)).equal(1);

      const recovered = await db('billing_jobs').first();

      expect(JSON.parse(recovered.payload_json)).deep.equal({ productCode: 'test', accountId: 'one', operationId: 'delete-one' });
      expect(await new AccountDeletionQueueDao(db).recoverDue(100)).equal(0);
    });

    it('makes exhausted work attention without granting a fresh retry budget', async () => {
      await new AccountDeletionDao(db).accept(input);
      await db('billing_jobs').update({ status: 'failed', attempts: 5 });

      expect(await new AccountDeletionQueueDao(db).recoverDue(100)).equal(1);

      const operation = await db('billing_account_deletions').first();

      expect(operation).include({ status: 'attention', failure_code: 'account_deletion_recovery_exhausted' });
      expect((await db('billing_accounts').first()).deletion_operation_id).equal('delete-one');
      expect((await db('billing_jobs').first()).attempts).equal(5);
    });

    it('does not allow earlier healthy jobs to starve a later missing dispatch', async () => {
      const operations = new AccountDeletionDao(db);

      for (let index = 0; index < 3; index++) {
        await operations.accept({ ...input, operationId: `delete-${index}`, accountId: `account-${index}` });
      }

      await db('billing_jobs').where({ job_id: 'account-deletion:delete-2' }).delete();

      expect(await new AccountDeletionQueueDao(db).recoverDue(1)).equal(1);
      expect(await db('billing_jobs').where({ job_id: 'account-deletion:delete-2' })).have.length(1);
    });

    it('leaves current owners and newer account generations untouched', async () => {
      const operations = new AccountDeletionDao(db);

      await operations.accept(input);
      await operations.claim(input.operationId, 'current-owner');
      await db('billing_jobs').update({ status: 'failed' });

      expect(await new AccountDeletionQueueDao(db).recoverDue(100)).equal(0);

      await db('billing_account_deletions').update({ locked_until: 0 });
      await db('billing_accounts').update({ lifecycle_generation: 2, deletion_operation_id: 'newer-operation' });
      await new AccountDeletionQueueDao(db).recoverDue(100);

      expect((await db('billing_account_deletions').first()).status).equal('processing');
    });
  });
});
