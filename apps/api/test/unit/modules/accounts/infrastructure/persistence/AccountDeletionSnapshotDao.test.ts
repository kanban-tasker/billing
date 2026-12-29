import { expect } from 'chai';
import type { Knex } from 'knex';
import { AccountDeletionDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDeletionDao.js';
import { AccountDeletionSnapshotDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDeletionSnapshotDao.js';
import { createDeletionTestDatabase } from './AccountDeletionTestDatabase.js';
import type { AccountDeletionClaim } from '../../../../../../src/modules/accounts/domain/AccountDeletionRepository.js';

describe('AccountDeletionSnapshotDao', () => {
  let db: Knex;
  let dao: AccountDeletionSnapshotDao;
  let claim: AccountDeletionClaim;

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
    dao = new AccountDeletionSnapshotDao(db);
  });

  afterEach(async () => db.destroy());

  describe('advance', () => {
    it('freezes at most100 subscriptions per transaction and resumes without duplicate steps', async () => {
      const rows = Array.from({ length: 205 }, (_, index) => ({
        billing_account_id: claim.billingAccountId,
        product_code: 'test',
        provider: 'stripe',
        provider_environment: 'sandbox',
        provider_subscription_id: `sub_${index}`,
        status: 'active'
      }));

      await db.batchInsert('billing_subscriptions', rows, 50);
      await db('billing_provider_customers').insert({ billing_account_id: claim.billingAccountId, provider: 'stripe', provider_customer_id: 'cus_one' });

      expect(await dao.advance(claim, { stripe: 'sandbox' })).equal('advanced');
      expect(await db('billing_account_deletion_steps')).have.length(100);
      expect(await dao.advance(claim, { stripe: 'sandbox' })).equal('advanced');
      expect(await db('billing_account_deletion_steps')).have.length(200);

      const replacement = new AccountDeletionSnapshotDao(db);

      expect(await replacement.advance(claim, { stripe: 'sandbox' })).equal('advanced');
      expect(await replacement.advance(claim, { stripe: 'sandbox' })).equal('complete');
      expect(await replacement.advance(claim, { stripe: 'sandbox' })).equal('complete');
      expect(await db('billing_account_deletion_steps')).have.length(206);

      const customer = await db('billing_account_deletion_steps').where({ kind: 'customer.anonymize' }).first();

      expect(JSON.parse(customer.request_json)).deep.equal({ providerCustomerId: 'cus_one', email: null, displayName: null });
    });

    it('retains store-managed warnings and excludes already canceled or foreign resources', async () => {
      await db('billing_subscriptions').insert([
        {
          billing_account_id: claim.billingAccountId,
          product_code: 'test',
          provider: 'apple',
          provider_subscription_id: 'store-paused',
          status: 'paused'
        },
        {
          billing_account_id: claim.billingAccountId,
          product_code: 'test',
          provider: 'google_play',
          provider_subscription_id: 'store-expired',
          status: 'expired'
        },
        {
          billing_account_id: claim.billingAccountId,
          product_code: 'test',
          provider: 'stripe',
          provider_subscription_id: 'canceled',
          status: 'canceled'
        },
        {
          billing_account_id: 999,
          product_code: 'test',
          provider: 'stripe',
          provider_subscription_id: 'foreign',
          status: 'active'
        }
      ]);
      await dao.advance(claim, { apple: 'sandbox', google_play: 'test' });

      const steps = await db('billing_account_deletion_steps').orderBy('resource_id');

      expect(steps).have.length(2);
      expect(steps.map(row => row.provider)).deep.equal(['apple', 'google_play']);
    });

    it('does not skip an uncertain earlier provider effect or publish a false completed snapshot', async () => {
      await db('billing_provider_operations').insert({
        operation_id: 'lost-checkout',
        billing_account_id: claim.billingAccountId,
        product_code: 'test',
        status: 'uncertain',
        operation_kind: 'checkout.create'
      });

      expect(await dao.advance(claim, { stripe: 'sandbox' })).equal('attention');

      const operation = await db('billing_account_deletions').first();

      expect(operation.status).equal('attention');
      expect(operation.failure_code).equal('account_deletion_prior_provider_outcome_uncertain');
      expect(operation.snapshot_complete).equal(0);
      expect(await db('billing_account_deletion_steps')).have.length(0);
    });

    it('rejects expired attempts before reading or freezing provider resources', async () => {
      await db('billing_account_deletions').update({ locked_until: new Date(0) });

      expect(await dao.advance(claim, {})).equal('lost');
      expect(await db('billing_account_deletion_steps')).have.length(0);
    });

    it('rolls back frozen steps when ownership expires inside the database transaction', async () => {
      await db('billing_subscriptions').insert({
        billing_account_id: claim.billingAccountId,
        product_code: 'test',
        provider: 'stripe',
        provider_environment: 'sandbox',
        provider_subscription_id: 'sub_one',
        status: 'active'
      });
      await db.raw(`CREATE TRIGGER expire_snapshot_owner AFTER INSERT ON billing_account_deletion_steps
        BEGIN UPDATE billing_account_deletions SET locked_until = 0; END`);

      const [outcome] = await Promise.allSettled([dao.advance(claim, { stripe: 'sandbox' })]);

      expect(outcome?.status).equal('rejected');
      expect(await db('billing_account_deletion_steps')).have.length(0);
      expect((await db('billing_account_deletions').first()).snapshot_cursor).equal(0);
    });
  });
});
