import { expect } from 'chai';
import type { Knex } from 'knex';
import { AccountDeletionDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDeletionDao.js';
import { AccountDeletionStepDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDeletionStepDao.js';
import { AccountDeletionSnapshotDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDeletionSnapshotDao.js';
import { createDeletionTestDatabase } from './AccountDeletionTestDatabase.js';
import type { AccountDeletionClaim } from '../../../../../../src/modules/accounts/domain/AccountDeletionRepository.js';
import type { AccountDeletionProviderResult } from '../../../../../../src/modules/accounts/domain/AccountDeletionProviderStep.js';

describe('AccountDeletionStepDao', () => {
  let db: Knex;
  let dao: AccountDeletionStepDao;
  let claim: AccountDeletionClaim;

  const result: AccountDeletionProviderResult = {
    kind: 'anonymized',
    provider: 'stripe',
    providerOperationId: 'provider-one',
    providerSubscriptionId: null,
    status: null,
    warningCode: null
  };

  beforeEach(async () => {
    db = await createDeletionTestDatabase();

    const operations = new AccountDeletionDao(db);

    await operations.accept({
      productCode: 'test',
      accountId: 'one',
      accountType: 'user',
      operationId: 'deletion-one',
      fingerprint: 'a'.repeat(64)
    });
    claim = (await operations.claim('deletion-one', 'replica-one'))!;
    await db('billing_provider_customers').insert({ billing_account_id: claim.billingAccountId, provider: 'stripe', provider_customer_id: 'cus_one' });

    const snapshots = new AccountDeletionSnapshotDao(db);

    await snapshots.advance(claim, { stripe: 'sandbox' });
    await snapshots.advance(claim, { stripe: 'sandbox' });
    dao = new AccountDeletionStepDao(db);
  });

  afterEach(async () => db.destroy());

  describe('complete', () => {
    it('persists a provider outcome once and never skips unresolved cleanup', async () => {
      const step = await dao.next(claim);

      expect(step).not.equal(undefined);
      expect(await dao.finishProviderCleanup(claim)).equal(false);
      expect(await dao.complete(claim, Number(step!.id), { ...result, provider: 'another-provider' })).equal(false);
      expect(await dao.complete(claim, Number(step!.id), result)).equal(true);
      expect(await dao.complete(claim, Number(step!.id), result)).equal(false);
      expect(await dao.next(claim)).equal(undefined);
      expect(await dao.finishProviderCleanup(claim)).equal(true);
      expect((await db('billing_account_deletions').first()).stage).equal('local_cleanup');
    });

    it('rejects delayed completion after lease takeover and preserves the current worker result', async () => {
      const step = await dao.next(claim);

      await db('billing_account_deletions').update({ locked_until: new Date(0) });

      const replacement = (await new AccountDeletionDao(db).claim(claim.operationId, 'replacement'))!;

      expect(await dao.complete(claim, Number(step!.id), result)).equal(false);
      expect(await dao.requireAttention(claim, 'late_worker_failure')).equal(false);
      expect(await dao.complete(replacement, Number(step!.id), result)).equal(true);
      expect(await dao.finishProviderCleanup(claim)).equal(false);
      expect(await dao.finishProviderCleanup(replacement)).equal(true);
    });

    it('rolls back a provider result if the lease expires before the transaction checkpoint', async () => {
      const step = await dao.next(claim);

      await db.raw(`CREATE TRIGGER expire_step_owner AFTER UPDATE ON billing_account_deletion_steps
        BEGIN UPDATE billing_account_deletions SET locked_until = 0; END`);

      const [outcome] = await Promise.allSettled([dao.complete(claim, Number(step!.id), result)]);

      expect(outcome?.status).equal('rejected');
      expect((await db('billing_account_deletion_steps').first()).status).equal('pending');
    });
  });

  describe('requireAttention', () => {
    it('exposes uncertain work without clearing the account fence or replaying its step', async () => {
      expect(await dao.requireAttention(claim, 'provider_outcome_uncertain')).equal(true);
      expect(await new AccountDeletionDao(db).claim(claim.operationId, 'another')).equal(null);
      expect((await db('billing_accounts').first()).deletion_operation_id).equal(claim.operationId);
      expect((await db('billing_account_deletion_steps').first()).status).equal('pending');
      expect((await db('billing_account_deletions').first()).failure_code).equal('provider_outcome_uncertain');
    });
  });
});
