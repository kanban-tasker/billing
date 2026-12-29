import { createGooglePlayLedgerFixture } from '../../../../../fixtures/google-play-ledger.js';
import { expect } from 'chai';
import sinon from 'sinon';
import knex from 'knex';
import type { Knex } from 'knex';
import { up as migrateGooglePlay } from '../../../../../../src/db/migrations/20260801000100_google_play_billing.js';
import { up as migrateQuarantine } from '../../../../../../src/db/migrations/20260809000100_google_play_purchase_quarantine.js';
import { HttpError } from '../../../../../../src/http/errors.js';
import { GooglePlayVerificationUnclaimedError } from '../../../../../../src/modules/google-play/application/GooglePlayVerificationUnclaimedError.js';
import { AesGcmGooglePlayTokenVault } from '../../../../../../src/modules/google-play/infrastructure/security/AesGcmGooglePlayTokenVault.js';
import { GooglePlayPurchaseTokenDao } from '../../../../../../src/modules/google-play/infrastructure/persistence/GooglePlayPurchaseTokenDao.js';
import { GooglePlayPurchaseTokenRepositoryImpl } from '../../../../../../src/modules/google-play/infrastructure/persistence/GooglePlayPurchaseTokenRepositoryImpl.js';
import { Sha256GooglePlayTokenHasher } from '../../../../../../src/modules/google-play/infrastructure/security/Sha256GooglePlayTokenHasher.js';

describe('GooglePlayPurchaseTokenRepositoryImpl', () => {
  let db: Knex;
  let dao: GooglePlayPurchaseTokenDao;
  let repository: GooglePlayPurchaseTokenRepositoryImpl;

  beforeEach(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('billing_accounts', (table) => {
      table.increments('id').primary();
      table.string('product_code').notNullable();
      table.string('external_account_id').notNullable();
    });
    await migrateGooglePlay(db);
    await db.schema.alterTable('billing_google_play_purchase_tokens', (table) => {
      table.string('provider_environment').nullable();
      table.string('reported_state').nullable();
    });
    await migrateQuarantine(db);
    await createGooglePlayLedgerFixture(db);
    await db.schema.createTable('billing_subscriptions', table => {
      table.integer('billing_account_id');
      table.string('product_code');
      table.string('provider_environment');
      table.string('provider');
      table.string('provider_subscription_id');
      table.text('metadata_json');
      table.string('status');
      table.string('raw_provider_status');
      table.timestamp('current_period_end');
      table.timestamp('updated_at');
    });
    dao = new GooglePlayPurchaseTokenDao(db);
    repository = new GooglePlayPurchaseTokenRepositoryImpl(
      dao,
      new AesGcmGooglePlayTokenVault(vaultConfig()),
      new Sha256GooglePlayTokenHasher(),
      { durationMs: 120000, renewalMs: 30000 }
    );
  });

  afterEach(async () => {
    sinon.restore();
    await db.destroy();
  });

  describe('runWithOperationLock', () => {
    it('defers background work immediately and bounds verification contention without releasing another lease', async () => {
      const clock = sinon.useFakeTimers();
      const claim = sinon.stub(dao, 'claimOperation').resolves(null);
      const release = sinon.stub(dao, 'releaseOperationLock');
      const work = sinon.stub().resolves();
      const busy = { status: 503, code: 'google_play_operation_busy' };
      const background = await repository.runWithOperationLock('token', work).catch(error => error);
      expect(background).to.include(busy);
      expect(background).not.to.be.instanceOf(GooglePlayVerificationUnclaimedError);
      expect(claim.callCount).to.equal(1);
      claim.resetHistory();
      const waiting = repository.runWithOperationLock('token', work, 'verification').catch(error => error);
      await clock.tickAsync(1_500);
      expect(await waiting).to.be.instanceOf(GooglePlayVerificationUnclaimedError).and.include(busy);
      expect(claim.callCount).to.equal(6);
      expect(work.called).to.equal(false);
      expect(release.called).to.equal(false);
    });

    it('counts slow database calls against the wait budget and propagates claim errors directly', async () => {
      const clock = sinon.useFakeTimers();
      const failure = new Error('database unavailable');
      const claim = sinon.stub(dao, 'claimOperation');
      claim.onFirstCall().callsFake(async () => { clock.tick(1_500); return null; });
      claim.onSecondCall().rejects(failure);
      const work = sinon.stub();
      const verify = () => repository.runWithOperationLock('token', work, 'verification').catch(error => error);
      expect(await verify()).to.include({ code: 'google_play_operation_busy' });
      expect(await verify()).to.equal(failure);
      expect(claim.callCount).to.equal(2);
      expect(work.called).to.equal(false);
    });

    it('never retries an error from inside an acquired verification lease', async () => {
      const clock = sinon.useFakeTimers();
      const lease = { purchaseTokenHash: 'token', token: 'owner', expiresAt: new Date(120_000) };
      const claim = sinon.stub(dao, 'claimOperation').onFirstCall().resolves(null).onSecondCall().resolves(lease);
      const renew = sinon.stub(dao, 'renewOperation').resolves(true);
      const release = sinon.stub(dao, 'releaseOperationLock').resolves(1);
      const failure = new HttpError(503, 'Service Unavailable', 'Busy', 'google_play_operation_busy');
      const work = sinon.stub().rejects(failure);
      const waiting = repository.runWithOperationLock('token', work, 'verification').catch(error => error);
      await clock.tickAsync(1_500);
      expect(await waiting).to.equal(failure);
      expect(claim.callCount).to.equal(2);
      expect(renew.calledOnceWithExactly(lease, 120_000)).to.equal(true);
      expect(work.calledOnce).to.equal(true);
      expect(release.calledOnceWithExactly('token', 'owner')).to.equal(true);
    });
  });

  describe('storeToken', () => {
    it('stores only encrypted token material and rejects cross-account replay', async () => {
      const [firstAccountId] = await db('billing_accounts').insert({
        product_code: 'example_notes',
        external_account_id: 'user-1'
      });
      const [secondAccountId] = await db('billing_accounts').insert({
        product_code: 'example_notes',
        external_account_id: 'user-2'
      });
      const stored = await repository.storeToken({
        purchaseToken: 'reusable-play-token',
        packageName: 'org.example.notes',
        productId: 'personal_monthly',
        productType: 'subscription'
      });
      const raw = await db('billing_google_play_purchase_tokens').where({ id: stored.id }).first();
      expect(JSON.stringify(raw)).not.to.contain('reusable-play-token');
      expect(await repository.readPurchaseToken(stored.purchaseTokenHash)).to.equal('reusable-play-token');

      const snapshot = {
        providerEnvironment: 'production' as const,
        productId: 'personal_monthly',
        productType: 'subscription' as const,
        purchaseState: 'active' as const,
        rawProviderStatus: 'SUBSCRIPTION_STATE_ACTIVE',
        acknowledgementState: 'pending' as const,
        consumptionState: 'not_required' as const,
        purchaseTime: new Date('2026-08-01T00:00:00Z'),
        expiryTime: new Date('2026-09-01T00:00:00Z'),
        cancelAtPeriodEnd: false,
        obfuscatedAccountId: 'opaque',
        basePlanId: 'monthly',
        linkedPurchaseToken: null,
        latestOrderId: 'order-1',
        quantity: 1
      };
      await repository.bindVerified({
        purchaseTokenHash: stored.purchaseTokenHash,
        billingAccountId: Number(firstAccountId),
        productCode: 'example_notes',
        snapshot,
        linkedPurchaseTokenHash: null,
        latestOrderIdHash: 'order-hash',
        finalizationStatus: 'pending'
      });

      let thrown: unknown;
      try {
        await repository.bindVerified({
          purchaseTokenHash: stored.purchaseTokenHash,
          billingAccountId: Number(secondAccountId),
          productCode: 'example_notes',
          snapshot,
          linkedPurchaseTokenHash: null,
          latestOrderIdHash: 'order-hash',
          finalizationStatus: 'pending'
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).to.be.instanceOf(HttpError);
      expect((thrown as HttpError).status).to.equal(409);

      const concurrent = await repository.storeToken({
        purchaseToken: 'concurrent-play-token',
        packageName: 'org.example.notes',
        productId: 'personal_monthly',
        productType: 'subscription'
      });
      const attempts = await Promise.allSettled([
        repository.bindVerified({
          purchaseTokenHash: concurrent.purchaseTokenHash,
          billingAccountId: Number(firstAccountId),
          productCode: 'example_notes',
          snapshot,
          linkedPurchaseTokenHash: null,
          latestOrderIdHash: 'order-hash',
          finalizationStatus: 'pending'
        }),
        repository.bindVerified({
          purchaseTokenHash: concurrent.purchaseTokenHash,
          billingAccountId: Number(secondAccountId),
          productCode: 'example_notes',
          snapshot,
          linkedPurchaseTokenHash: null,
          latestOrderIdHash: 'order-hash',
          finalizationStatus: 'pending'
        })
      ]);
      expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).to.have.length(1);
      expect(attempts.filter((attempt) => attempt.status === 'rejected')).to.have.length(1);
    });

    it('serializes token operations and keeps completed fulfillment monotonic', async () => {
      const stored = await repository.storeToken({
        purchaseToken: 'operation-lock-token',
        packageName: 'org.example.notes',
        productId: 'ai_credits_500',
        productType: 'one_time'
      });

      expect(
        await repository.tryAcquireOperationLock(stored.purchaseTokenHash, 'worker-one', new Date(Date.now() + 60_000))
      ).to.equal(true);
      expect(
        await repository.tryAcquireOperationLock(stored.purchaseTokenHash, 'worker-two', new Date(Date.now() + 60_000))
      ).to.equal(false);
      await repository.releaseOperationLock(stored.purchaseTokenHash, 'worker-one');
      expect(
        await repository.tryAcquireOperationLock(stored.purchaseTokenHash, 'worker-two', new Date(Date.now() + 60_000))
      ).to.equal(true);
      await repository.releaseOperationLock(stored.purchaseTokenHash, 'worker-two');

      await db('billing_google_play_purchase_tokens').where({ id: stored.id }).update({
        fulfillment_status: 'completed',
        finalization_status: 'pending'
      });
      await repository.markFulfillmentFailed(stored.purchaseTokenHash, 'duplicate_retry_failed');
      const afterFailure = await repository.findByHash(stored.purchaseTokenHash);
      expect(afterFailure).to.include({ fulfillmentStatus: 'completed', finalizationStatus: 'pending' });

      await repository.markVoided(stored.purchaseTokenHash, 'c'.repeat(64), new Date(), 'test');
      expect(await repository.markFulfilled(stored.purchaseTokenHash, 'pending')).to.equal(false);
    });
  });

  describe('getOrCreateAccountLink', () => {
    it('returns a stable opaque identifier for the account and package', async () => {
      const [billingAccountId] = await db('billing_accounts').insert({
        product_code: 'example_notes',
        external_account_id: 'user-1'
      });
      const input = {
        billingAccountId: Number(billingAccountId),
        productCode: 'example_notes',
        packageName: 'org.example.notes'
      };
      const first = await repository.getOrCreateAccountLink(input);
      const second = await repository.getOrCreateAccountLink(input);

      expect(first.obfuscatedAccountId).to.equal(second.obfuscatedAccountId);
      expect(first.obfuscatedAccountId).to.have.length(43);
      expect(first.obfuscatedAccountId).not.to.contain('user-1');
    });
  });

  describe('reconciliation state', () => {
    it('returns eligible and due retry rows while excluding future retries and quarantine', async () => {
      const due = await repository.storeToken({
        purchaseToken: 'due-retry-token',
        packageName: 'org.example.notes',
        productId: 'ai_credits_500',
        productType: 'one_time'
      });
      const future = await repository.storeToken({
        purchaseToken: 'future-retry-token',
        packageName: 'org.example.notes',
        productId: 'ai_credits_500',
        productType: 'one_time'
      });
      const quarantined = await repository.storeToken({
        purchaseToken: 'quarantined-token',
        packageName: 'org.example.notes',
        productId: 'ai_credits_500',
        productType: 'one_time'
      });

      await repository.scheduleReconciliationRetry(due.purchaseTokenHash, new Date(Date.now() - 60_000), 'temporary');
      await repository.scheduleReconciliationRetry(
        future.purchaseTokenHash,
        new Date(Date.now() + 60_000),
        'temporary'
      );
      await repository.quarantine(quarantined.purchaseTokenHash, 'unsafe_state');

      const records = await repository.listForReconciliation(20, new Date(Date.now() - 60 * 24 * 60 * 60_000));

      expect(records.map((record) => record.purchaseTokenHash)).to.deep.equal([due.purchaseTokenHash]);
      expect(await repository.findByHash(due.purchaseTokenHash)).to.include({
        reconciliationStatus: 'retry_wait',
        reconciliationAttempts: 1,
        reconciliationErrorCode: 'temporary'
      });
      expect(await repository.findByHash(quarantined.purchaseTokenHash)).to.include({
        reconciliationStatus: 'quarantined',
        reconciliationErrorCode: 'unsafe_state'
      });
    });

    it('clears retry state after successful reconciliation', async () => {
      const stored = await repository.storeToken({
        purchaseToken: 'recovered-token',
        packageName: 'org.example.notes',
        productId: 'personal_monthly',
        productType: 'subscription'
      });
      await repository.scheduleReconciliationRetry(stored.purchaseTokenHash, new Date(), 'publisher_503');

      await repository.clearReconciliationFailure(stored.purchaseTokenHash);

      expect(await repository.findByHash(stored.purchaseTokenHash)).to.include({
        reconciliationStatus: 'eligible',
        reconciliationAttempts: 0,
        reconciliationErrorCode: null,
        nextReconciliationAt: null
      });
    });
  });
});

function vaultConfig() {
  const key = Buffer.alloc(32, 7).toString('base64');
  return {
    getNumber: () => 1,
    getOptionalString: () => key,
    getOptional: () => ({})
  } as any;
}
