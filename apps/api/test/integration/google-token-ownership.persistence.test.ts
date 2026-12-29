import { expect } from 'chai';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { GooglePlayPurchaseTokenDao } from '../../src/modules/google-play/infrastructure/persistence/GooglePlayPurchaseTokenDao.js';
import { GooglePlayTokenExecutionContext } from '../../src/modules/google-play/infrastructure/GooglePlayTokenExecutionContext.js';
import { WorkLeaseDao } from '../../src/modules/jobs/infrastructure/persistence/WorkLeaseDao.js';
import { LeaseLostError } from '../../src/modules/jobs/domain/WorkLease.js';

for (const client of ['sqlite', 'pg'] as const) {
  const suite = client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe;
  suite(`Google token ownership (${client})`, () => {
    let database: Awaited<ReturnType<typeof disposableDatabase>>;
    let first: GooglePlayPurchaseTokenDao;
    let second: GooglePlayPurchaseTokenDao;
    let release: (() => Promise<void>) | undefined;
    const hash = 'a'.repeat(64);

    async function seedToken(created: typeof database) {
      database = created;
      first = new GooglePlayPurchaseTokenDao(database.first);
      second = new GooglePlayPurchaseTokenDao(database.second);
      await first.createToken({
        purchaseTokenHash: hash,
        encrypted: { ciphertext: 'disposable', iv: 'disposable', authTag: 'disposable', keyVersion: 1 },
        packageName: 'com.example.acceptance',
        productId: 'credits',
        productType: 'one_time'
      });
    }

    beforeEach(function () {
      this.timeout(15_000);
      // Migrations can outlast a test hook. Own this attempt before awaiting it.
      const creating = disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      const ready = creating.then(seedToken);
      release = async () => {
        // Mocha reports setup failures. Wait for any in-flight seed before teardown.
        const [created] = await Promise.allSettled([creating, ready]);
        if (created.status === 'fulfilled') await created.value.cleanup();
      };
      return ready;
    });

    afterEach(async function () {
      this.timeout(15_000);
      const cleanup = release;
      release = undefined;
      await cleanup?.();
    });

    it('allows one owner and renews only a currently valid claim', async () => {
      const claims =
        client === 'pg'
          ? await Promise.all([first.claimOperation(hash, 120000), second.claimOperation(hash, 120000)])
          : [await first.claimOperation(hash, 120000), await second.claimOperation(hash, 120000)];
      expect(claims.filter(Boolean)).to.have.length(1);
      expect(await first.renewOperation(claims.find(Boolean)!, 120000)).to.equal(true);
    });

    it('rejects stale renewal, token updates, financial authority, and release after takeover', async () => {
      const old = (await first.claimOperation(hash, 120000))!;
      await database
        .first('billing_google_play_purchase_tokens')
        .where({ purchase_token_hash: hash })
        .update({ operation_locked_until: new Date(0) });
      expect(await first.renewOperation(old, 120000)).to.equal(false);
      const current = (await second.claimOperation(hash, 120000))!;
      expect(current.token).not.to.equal(old.token);
      await GooglePlayTokenExecutionContext.run(current, new AbortController().signal, async () => {
        expect(await second.updateFinalization({ purchaseTokenHash: hash, status: 'completed' })).to.equal(1);
      });
      await GooglePlayTokenExecutionContext.run(old, new AbortController().signal, async () => {
        expect(await first.markVoided(hash, 'old-order', new Date(), 'stale')).to.equal(0);
        let failure: unknown;
        try {
          await database.first.transaction((transaction) => new WorkLeaseDao(transaction).assertExecutionAuthority());
        } catch (error) {
          failure = error;
        }
        expect(failure).to.be.instanceOf(LeaseLostError);
      });
      expect(await first.releaseOperationLock(hash, old.token)).to.equal(0);
      const row = await second.findToken(hash);
      expect(row?.operation_lock_id).to.equal(current.token);
      expect(row?.finalization_status).to.equal('completed');
      expect(row?.voided_at).to.equal(null);
    });

    it('does not let an unowned maintenance update overwrite active processing', async () => {
      await first.claimOperation(hash, 120000);
      expect(await second.scheduleReconciliationRetry(hash, new Date(), 'late_failure')).to.equal(0);
      expect((await second.findToken(hash))?.reconciliation_status).to.equal('eligible');
    });
  });
}
