import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import sinon from 'sinon';
import { up as operationMigration } from '../../src/db/migrations/20260919000300_provider_operations.js';
import { ProviderOperationDao } from '../../src/modules/providers/infrastructure/persistence/ProviderOperationDao.js';
import { ProviderOperationRepositoryImpl } from '../../src/modules/providers/infrastructure/persistence/ProviderOperationRepositoryImpl.js';
import { ProviderOperationExecutionContextImpl } from '../../src/modules/providers/infrastructure/ProviderOperationExecutionContextImpl.js';
import type {
  ClaimedProviderOperation,
  ProviderOperationAcquisition,
  ProviderOperationInput
} from '../../src/modules/providers/domain/ProviderOperationRepository.js';
import { UsageDao } from '../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { up as usageMigration } from '../../src/db/migrations/20260515000100_usage_credits_and_metronome.js';

const url = process.env.INTEGRITY_DATABASE_URL;

for (const client of ['sqlite', 'pg'] as const) {
  const suite = client === 'pg' && !url ? describe.skip : describe;
  suite(`ProviderOperations ${client}`, function () {
    this.timeout(15_000);
    let a: Knex;
    let b: Knex;
    let admin: Knex | undefined;
    let schema: string;
    let first: ProviderOperationRepositoryImpl;
    let second: ProviderOperationRepositoryImpl;
    beforeEach(async () => {
      if (client === 'pg') {
        if (!url || !new URL(url).pathname.startsWith('/billing_integrity'))
          throw new Error('Disposable database required.');
        schema = 'expiry_' + randomUUID().replaceAll('-', '');
        admin = knex({ client: 'pg', connection: url });
        await admin.schema.createSchema(schema);
        a = knex({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 3 } });
        b = knex({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 3 } });
      } else {
        a = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
        b = a;
      }
      await a.schema.createTable('billing_accounts', (table) => {
        table.increments('id');
        table.string('product_code');
        table.timestamp('deleted_at');
        table.string('external_account_id');
      });
      await a.schema.createTable('billing_subscriptions', (table) => {
        table.increments('id');
        table.integer('billing_account_id');
        table.string('product_code');
        table.string('status');
        table.timestamp('current_period_end');
        table.timestamp('updated_at');
      });
      await usageMigration(a);
      await a('billing_accounts').insert({ id: 1, product_code: 'test' });
      await operationMigration(a);
      first = new ProviderOperationRepositoryImpl(new ProviderOperationDao(a));
      second = new ProviderOperationRepositoryImpl(new ProviderOperationDao(b));
    });

    afterEach(async () => {
      sinon.restore();
      await a?.destroy();
      if (b !== a) await b?.destroy();
      if (admin) {
        await admin.schema.dropSchemaIfExists(schema, true);
        await admin.destroy();
        admin = undefined;
      }
    });

    const input: ProviderOperationInput = {
      productCode: 'test',
      billingAccountId: 1,
      accountGeneration: 1,
      provider: 'stripe',
      environment: 'test',
      kind: 'customer.create',
      scope: 'customer',
      identity: 'first-customer',
      fingerprint: 'same-input',
      request: { metadata: { product_code: 'test' } },
      replayWindowMs: 3600000
    };
    function claimed(result: ProviderOperationAcquisition): ClaimedProviderOperation {
      if (result.status !== 'claimed') throw new Error(`Expected ownership, got ${result.status}`);
      return result.operation;
    }

    it('allows only one concurrent owner and returns the durable result on matching replay', async () => {
      const attempts = await Promise.all([first.acquire(input, 'a'), second.acquire(input, 'b')]);
      expect(attempts.map((result) => result.status).sort()).to.deep.equal(['busy', 'claimed']);
      const owned = claimed(attempts.find((result) => result.status === 'claimed')!);
      expect(await first.succeed(owned, { customerId: 'synthetic-customer' })).to.equal(true);
      const replay = await second.acquire(input, 'b');
      expect(replay.status).to.equal('succeeded');
      if (replay.status === 'succeeded')
        expect(replay.operation.result).to.deep.equal({ customerId: 'synthetic-customer' });
      expect((await second.acquire({ ...input, fingerprint: 'changed' }, 'b')).status).to.equal('conflict');
    });

    it('recovers provider success with lost response using the exact persisted key and request', async () => {
      const remote = new Map<string, string>();
      const old = claimed(await first.acquire(input, 'a'));
      remote.set(old.providerKey, 'created-once');
      await first.uncertain(old);
      await a('billing_provider_operations').update({ retry_after: new Date(Date.now() - 1000) });
      const retry = claimed(await second.acquire(input, 'b'));
      expect(retry.providerKey).to.equal(old.providerKey);
      expect(retry.input.request).to.deep.equal(old.input.request);
      expect(remote.get(retry.providerKey)).to.equal('created-once');
      expect(await second.succeed(retry, { customerId: remote.get(retry.providerKey) })).to.equal(true);
      expect(remote.size).to.equal(1);
    });

    it('rejects stale financial effects and terminal updates after takeover', async () => {
      const old = claimed(await first.acquire(input, 'a'));
      await a('billing_provider_operations').update({ locked_until: new Date(Date.now() - 1000) });
      expect(await first.renew(old)).to.equal(false);
      const current = claimed(await second.acquire(input, 'b'));
      const context = new ProviderOperationExecutionContextImpl();
      const [effect] = await Promise.allSettled([
        context.run(
          old,
          () =>
            new UsageDao(a).grantCredits({
              productCode: 'test',
              billingAccountId: 1,
              meterCode: 'credits',
              grantType: 'purchased_topup',
              amount: 100,
              sourceType: 'purchase',
              sourceId: 'must-not-exist'
            }),
          new AbortController().signal
        )
      ]);
      expect(effect?.status).to.equal('rejected');
      expect(await a('billing_credit_grants')).to.have.length(0);
      expect(await second.succeed(current, 'current-result')).to.equal(true);
      expect(await first.succeed(old, 'stale-result')).to.equal(false);
      expect(await first.uncertain(old)).to.equal(false);
    });

    it('blocks automatic replay beyond provider retention and blocks another intent in an unresolved scope', async () => {
      const old = claimed(await first.acquire(input, 'a'));
      expect((await second.acquire({ ...input, identity: 'new-user-intent' }, 'b')).status).to.equal('busy');
      await first.uncertain(old);
      await a('billing_provider_operations').update({ retry_until: new Date(Date.now() - 1000), retry_after: null });
      expect((await second.acquire(input, 'b')).status).to.equal('attention');
    });

    it('invalidates old operations after account deletion and recreation', async () => {
      const old = claimed(await first.acquire(input, 'a'));
      await a('billing_accounts').update({ deleted_at: new Date() });
      expect(await first.succeed(old, 'late-result')).to.equal(false);
      await a('billing_accounts').update({ deleted_at: null, lifecycle_generation: 2 });
      expect(await first.renew(old)).to.equal(false);
      expect((await second.acquire(input, 'b')).status).to.equal('unavailable');
      expect((await second.acquire({ ...input, accountGeneration: 2 }, 'b')).status).to.equal('claimed');
    });
  });
}
