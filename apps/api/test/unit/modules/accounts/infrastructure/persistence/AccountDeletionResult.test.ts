import { expect } from 'chai';
import type { Knex } from 'knex';
import { AccountDeletionDao } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDeletionDao.js';
import { AccountDeletionRepositoryImpl } from '../../../../../../src/modules/accounts/infrastructure/persistence/AccountDeletionRepositoryImpl.js';
import { createDeletionTestDatabase } from './AccountDeletionTestDatabase.js';

describe('AccountDeletion immutable results', () => {
  let db: Knex;
  const identity = { productCode: 'test', accountId: 'one', operationId: 'deletion-one' };
  const acceptance = { ...identity, accountType: 'user', fingerprint: 'a'.repeat(64) };

  beforeEach(async () => {
    db = await createDeletionTestDatabase();
    await new AccountDeletionDao(db).accept(acceptance);
    await db('billing_account_deletion_steps').insert({
      deletion_operation_id: identity.operationId,
      kind: 'subscription.cancel',
      resource_id: 1,
      provider: 'stripe',
      provider_environment: 'sandbox',
      request_json: '{}',
      status: 'succeeded',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
      result_json: JSON.stringify({ kind: 'canceled', provider: 'stripe', providerSubscriptionId: 'sub_original', status: 'canceled' })
    });
  });

  afterEach(async () => db.destroy());

  it('requires complete operation and reauthorizes account/product before returning IDs', async () => {
    const repository = new AccountDeletionRepositoryImpl(new AccountDeletionDao(db));

    expect(await repository.readCanceledSubscriptions(identity)).equal(null);

    await db('billing_account_deletions').update({ status: 'ready_for_product_confirmation' });

    expect(await repository.readCanceledSubscriptions({ ...identity, accountId: 'foreign' })).equal(null);
    expect(await repository.readCanceledSubscriptions({ ...identity, productCode: 'foreign' })).equal(null);
    expect(await repository.readCanceledSubscriptions(identity)).deep.equal([
      { provider: 'stripe', providerSubscriptionId: 'sub_original', status: 'canceled' }
    ]);
  });

  it('joins matching different modern IDs but rejects incompatible request fingerprints', async () => {
    const dao = new AccountDeletionDao(db);
    const result = await dao.accept({ ...acceptance, operationId: 'other-attempt' });

    expect(result.status).equal('existing');

    if ('row' in result)
      expect(result.row.operation_id).equal(identity.operationId);

    expect((await dao.accept({ ...acceptance, operationId: 'conflicting', fingerprint: 'b'.repeat(64) })).status).equal('conflict');
    expect(await db('billing_account_deletions')).have.length(1);
    expect(await db('billing_jobs')).have.length(1);
  });

  it('rejects corrupt outcomes instead of substituting current subscriptions', async () => {
    await db('billing_account_deletions').update({ status: 'completed' });
    await db('billing_account_deletion_steps').update({ result_json: JSON.stringify({ kind: 'canceled', provider: 'paypal' }) });

    const [result] = await Promise.allSettled([
      new AccountDeletionRepositoryImpl(new AccountDeletionDao(db)).readCanceledSubscriptions(identity)
    ]);

    expect(result.status).equal('rejected');
  });
});
