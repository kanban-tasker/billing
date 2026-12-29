import { expect } from 'chai';
import type { Knex } from 'knex';
import { createDeletionTestDatabase } from './AccountDeletionTestDatabase.js';
import { AccountDeletionDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDeletionDao.js';
import { AccountDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDao.js';

describe('AccountDeletionDao', () => {
  let db: Knex;
  let dao: AccountDeletionDao;

  const input = {
    productCode: 'example_notes',
    accountId: 'disposable-one',
    accountType: 'user',
    operationId: 'deletion-one',
    fingerprint: 'a'.repeat(64)
  };

  beforeEach(async () => {
    db = await createDeletionTestDatabase();
    dao = new AccountDeletionDao(db);
  });

  afterEach(async () => db.destroy());

  describe('accept', () => {
    it('atomically fences an absent account and preserves the accepted identity/hash', async () => {
      expect((await dao.accept(input)).status).equal('accepted');
      expect((await dao.accept(input)).status).equal('existing');
      expect((await dao.accept({ ...input, fingerprint: 'b'.repeat(64) })).status).equal('conflict');
      expect((await dao.accept({ ...input, operationId: 'new-attempt' })).status).equal('existing');

      const account = await db('billing_accounts').first();

      expect(account.deleted_at).not.equal(null);
      expect(account.deletion_requested_at).not.equal(null);
      expect(account.deletion_operation_id).equal(input.operationId);
      expect(await db('billing_account_deletions')).have.length(1);

      let failure: unknown;

      try { await new AccountDao(db).upsert(input); } catch (error) { failure = error; }

      expect(failure).have.property('code', 'account_deletion_pending');
      expect(await dao.find({ ...input, accountId: 'someone-else' })).equal(undefined);
      expect(await dao.find({ ...input, productCode: 'another_product' })).equal(undefined);
    });
  });

  describe('claim', () => {
    it('permits one owner and rejects expired or replaced ownership', async () => {
      await dao.accept(input);

      const first = await dao.claim(input.operationId, 'replica-one');

      expect(first).not.equal(null);
      expect(await dao.claim(input.operationId, 'replica-two')).equal(null);
      expect(await dao.renew(first!)).equal(true);

      await db('billing_account_deletions').update({ locked_until: new Date(0) });

      expect(await dao.renew(first!)).equal(false);

      const next = await dao.claim(input.operationId, 'replica-two');

      expect(next).not.equal(null);
      expect(await dao.defer(first!, 0, 'stale')).equal(false);
      expect(await dao.defer(next!, 60_000, 'temporary_dependency')).equal(true);
      expect(await dao.claim(input.operationId, 'replica-three')).equal(null);
      expect((await dao.find(input))?.failure_code).equal('temporary_dependency');
    });
  });

  describe('confirmProductDeletion', () => {
    it('requires provider completion and retains the fence until product confirmation', async () => {
      await dao.accept(input);

      expect(await dao.confirmProductDeletion(input)).equal(false);

      await db('billing_account_deletions').update({ status: 'ready_for_product_confirmation', stage: 'product_confirmation' });

      expect(await dao.confirmProductDeletion({ ...input, accountId: 'another' })).equal(false);
      expect(await dao.confirmProductDeletion(input)).equal(true);

      const deleted = await db('billing_accounts').first();

      expect(deleted.deleted_at).not.equal(null);
      expect(deleted.deletion_requested_at).equal(null);
      expect(deleted.deletion_operation_id).equal(null);
      expect(await dao.confirmProductDeletion(input)).equal(true);
    });

    it('cannot clear a newer generation deletion with a delayed old confirmation', async () => {
      await dao.accept(input);
      await db('billing_account_deletions').update({ status: 'ready_for_product_confirmation', stage: 'product_confirmation' });
      await dao.confirmProductDeletion(input);
      await new AccountDao(db).upsert(input);

      const next = { ...input, operationId: 'deletion-two' };

      expect((await dao.accept(next)).status).equal('accepted');
      expect(await dao.confirmProductDeletion(input)).equal(true);

      const account = await db('billing_accounts').first();

      expect(account.lifecycle_generation).equal(2);
      expect(account.deletion_operation_id).equal(next.operationId);
      expect(account.deletion_requested_at).not.equal(null);
      expect((await dao.find(next))?.status).equal('pending');
    });
  });
});
