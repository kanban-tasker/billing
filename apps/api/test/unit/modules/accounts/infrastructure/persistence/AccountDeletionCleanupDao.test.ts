import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import { fileURLToPath } from 'node:url';
import { AccountDeletionDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDeletionDao.js';
import { AccountDeletionCleanupDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDeletionCleanupDao.js';
import { AccountDeletionSnapshotDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDeletionSnapshotDao.js';
import { AccountDeletionStepDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDeletionStepDao.js';
import { UsageDao } from '../../../../../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { ReviewAccessDao } from '../../../../../../src/modules/review-access/infrastructure/persistence/ReviewAccessDao.js';
import type { AccountDeletionClaim } from '../../../../../../src/modules/accounts/domain/AccountDeletionRepository.js';

describe('AccountDeletionCleanupDao', function() {
  this.timeout(30_000);

  let db: Knex;
  let dao: AccountDeletionCleanupDao;
  let claim: AccountDeletionClaim;

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      migrations: {
        directory: fileURLToPath(new URL('../../../../../../src/db/migrations', import.meta.url)),
        loadExtensions: ['.ts']
      }
    });
    await db.migrate.latest();

    const operations = new AccountDeletionDao(db);

    await operations.accept({
      productCode: 'test',
      accountId: 'one',
      accountType: 'user',
      operationId: 'deletion-one',
      fingerprint: 'a'.repeat(64)
    });
    claim = (await operations.claim('deletion-one', 'replica-one'))!;

    const snapshots = new AccountDeletionSnapshotDao(db);

    await snapshots.advance(claim, {});
    await snapshots.advance(claim, {});
    await new AccountDeletionStepDao(db).finishProviderCleanup(claim);
    dao = new AccountDeletionCleanupDao(db);
  });

  afterEach(async () => db.destroy());

  describe('advance', () => {
    it('minimizes contact and publishes one durable completion while retaining the account fence', async () => {
      await db('billing_accounts').update({ email: 'disposable@example.invalid', display_name: 'Disposable' });

      expect(await dao.advance(claim)).equal('ready');

      const operation = await db('billing_account_deletions').first();

      expect(operation.status).equal('ready_for_product_confirmation');
      expect(JSON.parse(operation.result_json)).deep.equal({ canceledSubscriptionCount: 0, contactAnonymized: true, warningCodes: [] });

      const account = await db('billing_accounts').first();

      expect(account.email).equal(null);
      expect(account.display_name).equal(null);
      expect(account.deletion_operation_id).equal(claim.operationId);
      expect(await dao.advance(claim)).equal('lost');
      expect(await db('billing_account_timeline_events').where({ event_type: 'account.privacy_deleted' })).have.length(1);
    });

    it('revokes a review grant and its unspent credit effect once while retaining audit/recovery work', async () => {
      const [grantId] = await db('billing_plan_access_grants').insert({
        billing_account_id: claim.billingAccountId,
        product_code: 'test',
        plan_code: 'pro',
        grant_type: 'store_review',
        starts_at: new Date(0),
        expires_at: new Date(Date.now() + 60_000),
        reason_code: 'fixture',
        idempotency_key: 'disposable-grant',
        created_by_subject: 'fixture'
      });

      await db('billing_accounts').update({ deleted_at: null });
      await new UsageDao(db).grantCredits({
        productCode: 'test',
        billingAccountId: claim.billingAccountId,
        meterCode: 'ai_credits',
        grantType: 'admin_grant',
        amount: 100,
        sourceProvider: 'admin',
        sourceType: 'plan_access_grant',
        sourceId: String(grantId)
      });
      await db('billing_accounts').update({ deleted_at: new Date() });

      expect(await dao.advance(claim)).equal('advanced');

      const grant = await db('billing_plan_access_grants').first();

      expect(grant.status).equal('revoked');
      expect(grant.version).equal(2);

      const credits = await db('billing_credit_grants').first();

      expect(credits.status).equal('revoked');
      expect(Number(credits.remaining_amount)).equal(0);
      expect(await db('billing_jobs').where({ job_type: 'review-access.finalize-revocation' })).have.length(1);
      expect(await dao.advance(claim)).equal('ready');
      expect((await db('billing_plan_access_grants').first()).version).equal(2);
      expect(await db('billing_jobs').where({ job_type: 'review-access.finalize-revocation' })).have.length(1);
    });

    it('rolls back contact minimization if final completion loses its lease', async () => {
      await db('billing_accounts').update({ email: 'disposable@example.invalid' });
      await db.raw(`CREATE TRIGGER expire_cleanup_owner AFTER UPDATE OF contact_deleted_at ON billing_accounts
        BEGIN UPDATE billing_account_deletions SET locked_until = 0; END`);

      const [result] = await Promise.allSettled([dao.advance(claim)]);

      expect(result?.status).equal('rejected');
      expect((await db('billing_accounts').first()).email).equal('disposable@example.invalid');
      expect(await db('billing_account_timeline_events')).have.length(0);
      expect((await db('billing_account_deletions').first()).stage).equal('local_cleanup');
    });

    it('rejects new store authorization and Apple account links after deletion admission', async () => {
      const review = new ReviewAccessDao(db);

      const results = await Promise.allSettled([
        review.createTestPurchaseAuthorization({
          billingAccountId: claim.billingAccountId,
          productCode: 'test',
          externalAccountId: 'one',
          provider: 'google_play',
          providerEnvironment: 'test',
          providerProductId: 'test-product',
          purchaseKind: 'consumable',
          validFrom: new Date(0),
          expiresAt: new Date(Date.now() + 60_000),
          maxDistinctTransactions: 1,
          batchId: 'fixture',
          reasonCode: 'fixture',
          idempotencyKey: 'late-authorization',
          createdBySubject: 'fixture'
        }),
        review.getOrCreateAppleAccountToken({
          billingAccountId: claim.billingAccountId,
          productCode: 'test',
          bundleId: 'test.bundle',
          providerEnvironment: 'sandbox'
        })
      ]);

      expect(results.map(result => result.status)).deep.equal(['rejected', 'rejected']);
      expect(await db('billing_test_purchase_authorizations')).have.length(0);
      expect(await db('billing_apple_account_links')).have.length(0);
    });
  });
});
