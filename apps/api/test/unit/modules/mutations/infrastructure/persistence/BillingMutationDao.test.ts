import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import { up as scopeSchema } from '../../../../../../src/db/migrations/20261107000200_scope_apple_recovery_operations.js';
import { up as missedSchema } from '../../../../../../src/db/migrations/20261107000100_apple_missed_periods.js';
import { up as appleSchema } from '../../../../../../src/db/migrations/20261106000100_apple_subscription_recovery.js';
import { up } from '../../../../../../src/db/migrations/20261104000100_billing_mutation_receipts.js';
import { BillingMutationDao } from '../../../../../../src/modules/mutations/infrastructure/persistence/BillingMutationDao.js';
import { BillingMutationRepositoryImpl } from '../../../../../../src/modules/mutations/infrastructure/persistence/BillingMutationRepositoryImpl.js';
import type { BillingMutationIdentity } from '../../../../../../src/modules/mutations/domain/BillingMutationRepository.js';

describe('BillingMutationDao', () => {
  let db: Knex;
  let dao: BillingMutationDao;
  const identity: BillingMutationIdentity = { productCode: 'fixture', accountId: 'one', operationId: 'd2bfe7bb-d4a1-4a81-98ec-39fe853db415', kind: 'Apple' };
  beforeEach(async () => { db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true }); await up(db); await appleSchema(db); await missedSchema(db); await scopeSchema(db); dao = new BillingMutationDao(db); });
  afterEach(async () => { await db.destroy(); });
  describe('admit', () => {
    it('admits only once and scopes identity by account and product', async () => {
      expect(await dao.admit(identity, 'hash')).equal(true);
      expect(await dao.admit(identity, 'hash')).equal(false);
      expect(await dao.admit({ ...identity, accountId: 'other' }, 'hash')).equal(true);
      expect(await dao.admit({ ...identity, productCode: 'other' }, 'hash')).equal(true);
    });
  });
  describe('reconcile', () => {
    it('fences late requests after proving non-admission', async () => {
      expect((await dao.reconcile(identity)).state).equal('not_admitted');
      expect(await dao.admit(identity, 'hash')).equal(false);
      expect((await dao.reconcile(identity)).state).equal('not_admitted');
    });
    it('preserves outcomes across repository restart and never settles executing work by age', async () => {
      await dao.admit(identity, 'hash');
      await db('billing_mutation_receipts').update({ updated_at: new Date(0) });
      expect((await new BillingMutationRepositoryImpl(new BillingMutationDao(db)).reconcile(identity)).state).equal('uncertain');
      expect((await dao.reconcile(identity)).state).equal('executing');
      await dao.finish(identity, 'succeeded');
      expect((await new BillingMutationDao(db).reconcile(identity)).state).equal('succeeded');
    });
    it('allows a restarted Apple recovery to reconcile only from its exact destination delivery', async () => {
      await dao.admit(identity, 'hash');
      await dao.finish(identity, 'uncertain');
      const row = { product_code: identity.productCode, account_id: 10, environment: 'sandbox', transaction_id: 'tx', store_product_id: 'personal' };
      await db('billing_apple_recovery_operations').insert({ ...row, external_account: identity.accountId, operation_id: identity.operationId });
      await db('billing_apple_deliveries').insert({ ...row, account_id: 9 });
      expect((await dao.reconcile(identity)).state).equal('uncertain');
      await db('billing_apple_deliveries').insert(row);
      expect((await new BillingMutationDao(db).reconcile(identity)).state).equal('succeeded');
    });
    it('tracks identical operation UUIDs independently across products and accounts', async () => {
      const base={operation_id:identity.operationId,account_id:102,environment:'sandbox',transaction_id:'t',store_product_id:'monthly'};
      await db('billing_apple_recovery_operations').insert([
        {...base,product_code:'one',external_account:'a'},
        {...base,product_code:'two',external_account:'a'},
        {...base,product_code:'one',external_account:'b'}]);
      expect(await db('billing_apple_recovery_operations')).length(3);
    });
    it('fences an interrupted missed-purchase settlement and recognizes atomic completion after restart', async () => {
      await dao.admit(identity,'hash');
      const row = {product_code:identity.productCode,account_id:102,environment:'sandbox',transaction_id:'renewal',store_product_id:'monthly',
        external_account:identity.accountId,operation_id:identity.operationId,settlement_state:'ready'};
      await db('billing_apple_recovery_operations').insert(row);
      await dao.finish(identity,'uncertain');
      expect((await dao.reconcile(identity)).state).equal('rejected');
      expect(await db('billing_apple_recovery_operations').where({settlement_state:'ready'}).update({settlement_state:'settled'})).equal(0);
      const second = {...identity,operationId:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'};
      await dao.admit(second,'hash');
      await db('billing_apple_recovery_operations').insert({...row,operation_id:second.operationId,settlement_state:'settled'});
      expect((await new BillingMutationDao(db).reconcile(second)).state).equal('succeeded');
    });
    it('cannot settle another account receipt or change a completed outcome', async () => {
      await dao.admit(identity, 'hash');
      const wrong = await Promise.allSettled([dao.finish({ ...identity, accountId: 'other' }, 'succeeded')]);
      expect(wrong[0]?.status).equal('rejected');
      expect((await dao.reconcile(identity)).state).equal('executing');
      await dao.finish(identity, 'rejected');
      const again = await Promise.allSettled([dao.finish(identity, 'succeeded')]);
      expect(again[0]?.status).equal('rejected');
      expect((await dao.reconcile(identity)).state).equal('rejected');
    });
  });
});
