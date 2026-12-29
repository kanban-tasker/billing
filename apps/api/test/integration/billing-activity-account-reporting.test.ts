import { expect } from 'chai';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { BillingActivityDao } from '../../src/modules/billing-activity/infrastructure/persistence/BillingActivityDao.js';
import { BillingActivityRepositoryImpl } from '../../src/modules/billing-activity/infrastructure/persistence/BillingActivityRepositoryImpl.js';

for (const client of ['sqlite', 'pg'] as const) {
  (client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)(`Billing activity account reporting on ${client}`, function () {
    this.timeout(15000);
    it('resolves all providers within product scope in a read-only transaction without touching fulfillment', async () => {
      const { first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      try {
        await db('billing_products').insert([{ product_code: 'activity_fixture', name: 'Activity fixture' },
          { product_code: 'foreign_fixture', name: 'Other fixture' }]);
        await db('billing_accounts').insert([{ id: 1, product_code: 'activity_fixture', external_account_id: '61', external_account_type: 'user' },
          { id: 2, product_code: 'foreign_fixture', external_account_id: 'foreign-identity', external_account_type: 'user' }]);
        await db('billing_subscriptions').insert({ billing_account_id: 1, product_code: 'activity_fixture', plan_code: 'personal_monthly',
          provider: 'apple', provider_environment: 'production', provider_subscription_id: 'fixture-chain', status: 'active' });
        await db('billing_credit_grants').insert({ grant_id: 'fixture-grant', billing_account_id: 1, product_code: 'activity_fixture',
          meter_code: 'ai_credits', grant_type: 'monthly_subscription', source_provider: 'apple', source_type: 'subscription',
          source_id: 'fixture-period', original_amount: 250, remaining_amount: 250, status: 'active' });
        const dao = new BillingActivityDao(db);
        for (const provider of ['apple', 'google_play', 'stripe', 'paypal'] as const) {
          await dao.record({ dedupeKey: `fixture:${provider}`, productCode: 'activity_fixture', billingAccountId: 1,
            provider, activityType: 'subscription', eventType: 'active', title: 'Active subscription' });
        }
        await dao.record({ dedupeKey: 'foreign-reference', productCode: 'activity_fixture', billingAccountId: 2,
          activityType: 'payment', eventType: 'paid', title: 'Scoped identity must not leak' });
        const tables = ['billing_accounts', 'billing_subscriptions', 'billing_credit_grants', 'billing_activity_events'];
        const before = await Promise.all(tables.map(table => db(table).select('*').orderBy('id')));
        await db.transaction(async transaction => {
          if (client === 'pg') await transaction.raw('SET TRANSACTION READ ONLY');
          const repository = new BillingActivityRepositoryImpl(new BillingActivityDao(transaction));
          const rows = await repository.list({ productCode: 'activity_fixture', externalAccountId: '61' });
          expect(rows).to.have.length(4);
          expect(rows.every(row => row.billingAccountId === 1 && row.externalAccountId === '61')).to.equal(true);
          expect(await repository.list({ productCode: 'activity_fixture', search: '61', provider: 'apple' })).to.have.length(1);
          expect(await repository.list({ productCode: 'activity_fixture', externalAccountId: 'foreign-identity' })).to.have.length(0);
        });
        expect(await Promise.all(tables.map(table => db(table).select('*').orderBy('id')))).to.deep.equal(before);
        expect(await db('billing_apple_deliveries')).to.have.length(0);
      } finally { await cleanup(); }
    });
  });
}
