import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import sinon from 'sinon';
import knex, { type Knex } from 'knex';
import { AccountDeletionDao } from '../../src/modules/accounts/infrastructure/persistence/AccountDeletionDao.js';
import { AccountDao } from '../../src/modules/accounts/infrastructure/persistence/AccountDao.js';
import { ProviderOperationDao } from '../../src/modules/providers/infrastructure/persistence/ProviderOperationDao.js';
import { ProviderOperationRepositoryImpl } from '../../src/modules/providers/infrastructure/persistence/ProviderOperationRepositoryImpl.js';
import { ProviderOperationExecutionContextImpl } from '../../src/modules/providers/infrastructure/ProviderOperationExecutionContextImpl.js';
import { WorkLeaseDao } from '../../src/modules/jobs/infrastructure/persistence/WorkLeaseDao.js';
import type { ProviderOperationInput } from '../../src/modules/providers/domain/ProviderOperationRepository.js';
import { AccountDeletionRepositoryImpl } from '../../src/modules/accounts/infrastructure/persistence/AccountDeletionRepositoryImpl.js';
import { AccountDeletionStepDao } from '../../src/modules/accounts/infrastructure/persistence/AccountDeletionStepDao.js';
import { AccountDeletionStepRepositoryImpl } from '../../src/modules/accounts/infrastructure/persistence/AccountDeletionStepRepositoryImpl.js';
import { AccountDeletionSnapshotDao } from '../../src/modules/accounts/infrastructure/persistence/AccountDeletionSnapshotDao.js';
import { AccountDeletionCleanupDao } from '../../src/modules/accounts/infrastructure/persistence/AccountDeletionCleanupDao.js';
import { AccountDeletionProgressRepositoryImpl } from '../../src/modules/accounts/infrastructure/persistence/AccountDeletionProgressRepositoryImpl.js';
import { AccountDeletionRecoveryService } from '../../src/modules/accounts/application/AccountDeletionRecoveryService.js';
import { AccountDeletionQueueDao } from '../../src/modules/accounts/infrastructure/persistence/AccountDeletionQueueDao.js';

interface SchemaOwnership {
  ownsSchema: boolean;
}

function requireFixtureSchema(schema: string | undefined): asserts schema is string {
  if (!schema || !/^deletion_[a-f0-9]{32}$/.test(schema)) {
    throw new Error('Exact generated account-deletion fixture schema required.');
  }
}

async function createFixtureSchema(admin: Knex, schema: string, ownership: SchemaOwnership): Promise<void> {
  requireFixtureSchema(schema);

  if (ownership.ownsSchema)
    throw new Error('A fixture schema is already owned.');

  const existing = await admin('pg_namespace').where({ nspname: schema }).first('nspname');

  if (existing)
    throw new Error('Account-deletion fixture schema already exists; preserve it.');

  await admin.schema.createSchema(schema);
  ownership.ownsSchema = true;
}

async function cleanupFixture(
  admin: Knex | undefined,
  schema: string | undefined,
  ownership: SchemaOwnership,
  pools: readonly Pick<Knex, 'destroy'>[]
): Promise<void> {
  try {
    const results = await Promise.allSettled(pools.map(async pool => pool.destroy()));
    const failed = results.find(result => result.status === 'rejected');

    if (failed?.status === 'rejected')
      throw failed.reason;
  } finally {
    try {
      if (admin && ownership.ownsSchema) {
        requireFixtureSchema(schema);
        await admin.schema.dropSchema(schema, true);
        ownership.ownsSchema = false;
      }
    } finally {
      await admin?.destroy();
    }
  }
}

describe('AccountDeletion PostgreSQL fixture ownership', () => {
  const schema = `deletion_${'a'.repeat(32)}`;

  function fixture(existing = false) {
    const query = { where: sinon.stub(), first: sinon.stub().resolves(existing ? { nspname: schema } : undefined) };

    query.where.returns(query);

    const admin = Object.assign(sinon.stub().returns(query), {
      schema: { createSchema: sinon.stub().resolves(), dropSchema: sinon.stub().resolves() },
      destroy: sinon.stub().resolves()
    });

    return { admin, connection: admin as unknown as Knex, ownership: { ownsSchema: false } };
  }

  it('preserves a preexisting schema without attempting CREATE or DROP', async () => {
    const context = fixture(true);
    const [result] = await Promise.allSettled([createFixtureSchema(context.connection, schema, context.ownership)]);

    expect(result?.status).equal('rejected');

    await cleanupFixture(context.connection, schema, context.ownership, []);

    sinon.assert.notCalled(context.admin.schema.createSchema);
    sinon.assert.notCalled(context.admin.schema.dropSchema);
    sinon.assert.calledOnce(context.admin.destroy);
    expect(context.ownership.ownsSchema).equal(false);
  });

  it('does not claim or drop a schema when CREATE loses a collision race', async () => {
    const context = fixture();

    context.admin.schema.createSchema.rejects(new Error('Synthetic CREATE collision'));

    const [result] = await Promise.allSettled([createFixtureSchema(context.connection, schema, context.ownership)]);

    expect(result?.status).equal('rejected');

    await cleanupFixture(context.connection, schema, context.ownership, []);

    sinon.assert.notCalled(context.admin.schema.dropSchema);
    sinon.assert.calledOnce(context.admin.destroy);
    expect(context.ownership.ownsSchema).equal(false);
  });

  it('marks ownership only after successful CREATE and drops only that exact schema', async () => {
    const context = fixture();
    let completeCreate!: () => void;

    context.admin.schema.createSchema.callsFake(() => new Promise<void>(resolve => { completeCreate = resolve; }));

    const creation = createFixtureSchema(context.connection, schema, context.ownership);

    await Promise.resolve();

    expect(context.ownership.ownsSchema).equal(false);

    completeCreate();
    await creation;

    expect(context.ownership.ownsSchema).equal(true);

    await cleanupFixture(context.connection, schema, context.ownership, []);

    sinon.assert.calledOnceWithExactly(context.admin.schema.dropSchema, schema, true);
    sinon.assert.calledOnce(context.admin.destroy);
    expect(context.ownership.ownsSchema).equal(false);
  });

  it('destroys both pools and the admin even if a pool teardown fails', async () => {
    const context = fixture();

    await createFixtureSchema(context.connection, schema, context.ownership);

    const first = { destroy: sinon.stub().rejects(new Error('Synthetic pool failure')) };
    const second = { destroy: sinon.stub().resolves() };
    const [result] = await Promise.allSettled([cleanupFixture(context.connection, schema, context.ownership, [first, second])]);

    expect(result?.status).equal('rejected');
    sinon.assert.calledOnce(first.destroy);
    sinon.assert.calledOnce(second.destroy);
    sinon.assert.calledOnceWithExactly(context.admin.schema.dropSchema, schema, true);
    sinon.assert.calledOnce(context.admin.destroy);
  });

  it('destroys the admin and retains unresolved ownership if owned DROP fails', async () => {
    const context = fixture();

    await createFixtureSchema(context.connection, schema, context.ownership);
    context.admin.schema.dropSchema.rejects(new Error('Synthetic DROP failure'));

    const [result] = await Promise.allSettled([cleanupFixture(context.connection, schema, context.ownership, [])]);

    expect(result?.status).equal('rejected');
    sinon.assert.calledOnce(context.admin.destroy);
    expect(context.ownership.ownsSchema).equal(true);
  });

  it('rejects a non-generated schema before any database operation', async () => {
    const context = fixture();
    const [result] = await Promise.allSettled([createFixtureSchema(context.connection, 'public', context.ownership)]);

    expect(result?.status).equal('rejected');
    sinon.assert.notCalled(context.admin);
    sinon.assert.notCalled(context.admin.schema.createSchema);
  });
});

const url = process.env.INTEGRITY_DATABASE_URL;
(url ? describe : describe.skip)('AccountDeletion PostgreSQL', function() {
  this.timeout(30_000);

  let admin: Knex | undefined;
  let a: Knex;
  let b: Knex;
  let schema: string | undefined;
  let ownership: SchemaOwnership;
  let pools: Knex[];

  const input = {
    productCode: 'test',
    accountId: 'disposable-deletion',
    accountType: 'user',
    operationId: 'deletion-one',
    fingerprint: 'a'.repeat(64)
  };

  beforeEach(async () => {
    admin = undefined;
    schema = undefined;
    ownership = { ownsSchema: false };
    pools = [];

    if (!url || !new URL(url).pathname.startsWith('/billing_integrity'))
      throw new Error('Use a disposable billing_integrity database.');

    schema = `deletion_${randomUUID().replaceAll('-', '')}`;
    admin = knex({ client: 'pg', connection: url, pool: { min: 0, max: 2 } });
    await createFixtureSchema(admin, schema, ownership);

    const options = {
      client: 'pg',
      connection: url,
      searchPath: [schema],
      pool: { min: 0, max: 3 },
      migrations: {
        directory: fileURLToPath(new URL('../../src/db/migrations', import.meta.url)),
        schemaName: schema,
        loadExtensions: ['.ts']
      }
    };

    a = knex(options);
    pools.push(a);
    b = knex(options);
    pools.push(b);
    await a.migrate.latest();
  });

  afterEach(async () => {
    await cleanupFixture(admin, schema, ownership, pools);
  });

  it('serializes concurrent admission and claims across independent database pools', async () => {
    const first = new AccountDeletionDao(a);
    const second = new AccountDeletionDao(b);
    const accepted = await Promise.all([first.accept(input), second.accept(input)]);

    expect(accepted.map(result => result.status).sort()).deep.equal(['accepted', 'existing']);

    const claims = await Promise.all([first.claim(input.operationId, 'one'), second.claim(input.operationId, 'two')]);

    expect(claims.filter(Boolean)).have.length(1);

    const previous = claims.find(Boolean)!;

    await a('billing_account_deletions').update({ locked_until: new Date(0) });

    const replacement = await second.claim(input.operationId, 'replacement');

    expect(replacement).not.equal(null);
    expect(await first.defer(previous, 0, 'stale')).equal(false);
    expect(await second.renew(replacement!)).equal(true);
    expect(await a('billing_account_deletions')).have.length(1);
  });

  it('does not reactivate before product confirmation or let old confirmation erase a newer deletion', async () => {
    const first = new AccountDeletionDao(a);
    const second = new AccountDeletionDao(b);

    await first.accept(input);

    const [blocked] = await Promise.allSettled([new AccountDao(b).upsert(input)]);

    expect(blocked?.status).equal('rejected');

    await a('billing_account_deletions').update({ status: 'ready_for_product_confirmation', stage: 'product_confirmation' });

    expect(await second.confirmProductDeletion(input)).equal(true);

    const account = await new AccountDao(a).upsert({ ...input, displayName: 'Reactivated' });
    expect(account).deep.equal(await a('billing_accounts').first());
    expect(account.display_name).equal('Reactivated');
    expect(Number(account.lifecycle_generation)).equal(2);

    const newer = { ...input, operationId: 'deletion-two' };

    expect((await first.accept(newer)).status).equal('accepted');
    expect(await second.confirmProductDeletion(input)).equal(true);
    expect((await a('billing_accounts').first()).deletion_operation_id).equal(newer.operationId);
  });

  it('allows only current deletion-owned provider cleanup and fences stale provider authority', async () => {
    await new AccountDeletionDao(a).accept(input);

    const account = await a('billing_accounts').first();

    const operation: ProviderOperationInput = {
      productCode: input.productCode,
      billingAccountId: Number(account.id),
      accountGeneration: 1,
      provider: 'stripe',
      environment: 'sandbox',
      kind: 'account-delete.customer.anonymize',
      deletionOperationId: input.operationId,
      scope: 'customer:1',
      identity: 'cleanup-one',
      fingerprint: 'a'.repeat(64),
      request: { providerCustomerId: 'cus_one', email: null, displayName: null },
      replayWindowMs: 60_000
    };

    const repository = new ProviderOperationRepositoryImpl(new ProviderOperationDao(a));

    expect((await repository.acquire({ ...operation, kind: 'customer.create' }, 'wrong-kind')).status).equal('unavailable');
    expect((await repository.acquire({ ...operation, deletionOperationId: 'foreign-operation' }, 'wrong-owner')).status).equal('unavailable');

    const result = await repository.acquire(operation, 'deletion-worker');

    expect(result.status).equal('claimed');

    if (result.status !== 'claimed')
      throw new Error('Expected current provider owner.');

    const execution = new ProviderOperationExecutionContextImpl();

    await execution.run(result.operation, () => new WorkLeaseDao(a).assertExecutionAuthority(), new AbortController().signal);
    await b('billing_accounts').update({ lifecycle_generation: 2, deletion_operation_id: 'newer-deletion' });

    const [stale] = await Promise.allSettled([
      execution.run(result.operation, () => new WorkLeaseDao(a).assertExecutionAuthority(), new AbortController().signal)
    ]);

    expect(stale?.status).equal('rejected');
    expect(await repository.succeed(result.operation, { anonymized: true })).equal(false);
  });

  it('resumes bounded batches through another pool and publishes only a bounded product-confirmation result', async () => {
    const repository = new AccountDeletionRepositoryImpl(new AccountDeletionDao(a));

    await repository.accept(input);

    const account = await a('billing_accounts').first();

    await a('billing_accounts').where({ id: account.id }).update({ email: 'disposable@example.invalid', display_name: 'Disposable' });
    await a('billing_provider_customers').insert({
      billing_account_id: account.id,
      provider: 'stripe',
      provider_customer_id: 'cus_disposable'
    });

    let calls = 0;

    function worker(db: Knex) {
      return new AccountDeletionRecoveryService(
        new AccountDeletionRepositoryImpl(new AccountDeletionDao(db)),
        new AccountDeletionProgressRepositoryImpl(new AccountDeletionSnapshotDao(db), new AccountDeletionCleanupDao(db), { stripe: 'sandbox' }),
        new AccountDeletionStepRepositoryImpl(new AccountDeletionStepDao(db)),
        {
          execute: async () => {
            calls++;

            return {
              kind: 'anonymized',
              provider: 'stripe',
              providerOperationId: 'provider-disposable',
              providerSubscriptionId: null,
              status: null,
              warningCode: null
            };
          }
        },
        { durationMs: 120_000, renewalMs: 30_000 }
      );
    }

    expect(await worker(a).process(input.operationId)).equal('pending');
    expect(await worker(b).process(input.operationId)).equal('pending');
    expect(await worker(a).process(input.operationId)).equal('pending');
    expect(calls).equal(1);
    expect(await worker(b).process(input.operationId)).equal('pending');
    expect(await worker(a).process(input.operationId)).equal('ready');

    const status = await repository.find(input);

    expect(status).include({ status: 'ready_for_product_confirmation', stage: 'product_confirmation' });
    expect(status!.result).deep.equal({ canceledSubscriptionCount: 0, contactAnonymized: true, warningCodes: [] });
    expect((await b('billing_accounts').first()).email).equal(null);
    expect((await b('billing_accounts').first()).deletion_operation_id).equal(input.operationId);
    expect(await worker(b).process(input.operationId)).equal('unclaimed');
    expect(calls).equal(1);
    expect(await repository.confirmProductDeletion(input)).equal(true);
    expect((await repository.find(input))!.status).equal('completed');
  });

  it('recovers one durable dispatch across pools and preserves an exhausted retry budget', async () => {
    await new AccountDeletionDao(a).accept(input);

    expect(await a('billing_jobs').where({ job_type: 'account-deletion.recover' })).have.length(1);

    await a('billing_jobs').where({ job_type: 'account-deletion.recover' }).delete();
    await Promise.all([new AccountDeletionQueueDao(a).recoverDue(100), new AccountDeletionQueueDao(b).recoverDue(100)]);

    expect(await a('billing_jobs').where({ job_type: 'account-deletion.recover' })).have.length(1);

    await a('billing_jobs').where({ job_type: 'account-deletion.recover' }).update({ status: 'failed', attempts: 5 });

    expect(await new AccountDeletionQueueDao(b).recoverDue(100)).equal(1);
    expect((await a('billing_account_deletions').first()).status).equal('attention');
    expect((await a('billing_jobs').first()).attempts).equal(5);
    expect((await a('billing_accounts').first()).deletion_operation_id).equal(input.operationId);
  });

  it('joins overlapping legacy/new admission into one workflow and one provider claim', async () => {
    const oldClient = new AccountDeletionDao(a);
    const newClient = new AccountDeletionDao(b);

    const [legacy, modern] = await Promise.all([
      oldClient.acceptLegacy({
        productCode: input.productCode,
        accountId: input.accountId,
        accountType: input.accountType,
        fingerprint: input.fingerprint
      }),
      newClient.accept(input)
    ]);

    expect(['accepted', 'existing']).include(legacy.status);
    expect(['accepted', 'existing']).include(modern.status);

    const rows = await a('billing_account_deletions');

    expect(rows).have.length(1);
    expect(await a('billing_jobs').where({ job_type: 'account-deletion.recover' })).have.length(1);

    const canonicalId = String(rows[0].operation_id);

    if ('row' in legacy)
      expect(legacy.row.operation_id).equal(canonicalId);

    if ('row' in modern)
      expect(modern.row.operation_id).equal(canonicalId);

    const repeated = await newClient.acceptLegacy({ ...input });

    expect(repeated.status).equal('existing');

    if ('row' in repeated)
      expect(repeated.row.operation_id).equal(canonicalId);

    const operation: ProviderOperationInput = {
      productCode: input.productCode,
      billingAccountId: Number(rows[0].billing_account_id),
      accountGeneration: 1,
      provider: 'stripe',
      environment: 'sandbox',
      kind: 'account-delete.customer.anonymize',
      deletionOperationId: canonicalId,
      scope: 'customer:1',
      identity: `${canonicalId}:1`,
      fingerprint: 'a'.repeat(64),
      request: { providerCustomerId: 'cus_disposable', email: null, displayName: null },
      replayWindowMs: 60_000
    };

    const claims = await Promise.all([
      new ProviderOperationRepositoryImpl(new ProviderOperationDao(a)).acquire(operation, 'legacy-worker'),
      new ProviderOperationRepositoryImpl(new ProviderOperationDao(b)).acquire(operation, 'new-worker')
    ]);

    expect(claims.map(claim => claim.status).sort()).deep.equal(['busy', 'claimed']);
    expect(await a('billing_provider_operations')).have.length(1);
  });

  it('reads the full immutable completed cancellation result without crossing account/product scope', async () => {
    await new AccountDeletionDao(a).accept(input);
    await a('billing_account_deletion_steps').insert(Array.from({ length: 121 }, (_, index) => ({
      deletion_operation_id: input.operationId,
      kind: 'subscription.cancel',
      resource_id: index + 1,
      provider: 'stripe',
      provider_environment: 'sandbox',
      request_json: '{}',
      status: 'succeeded',
      result_json: JSON.stringify({ kind: 'canceled', provider: 'stripe', providerSubscriptionId: `sub_${index}`, status: 'canceled' }),
      created_at: a.fn.now(),
      updated_at: a.fn.now()
    })));

    const reader = new AccountDeletionRepositoryImpl(new AccountDeletionDao(b));

    expect(await reader.readCanceledSubscriptions(input)).equal(null);

    await a('billing_account_deletions').update({ status: 'ready_for_product_confirmation', stage: 'product_confirmation' });

    const result = await reader.readCanceledSubscriptions(input);

    expect(result).have.length(121);
    expect(result?.[120]?.providerSubscriptionId).equal('sub_120');
    expect(await reader.readCanceledSubscriptions({ ...input, accountId: 'foreign' })).equal(null);
    expect(await reader.readCanceledSubscriptions({ ...input, productCode: 'foreign' })).equal(null);
  });
});
