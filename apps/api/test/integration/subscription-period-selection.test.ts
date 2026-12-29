import { expect } from 'chai';
import { createContainer } from '../../src/di/inversify.config.js';
import { TYPES } from '../../src/di/types.js';
import type { ResolveEntitlementsUseCase } from '../../src/modules/entitlements/application/ResolveEntitlementsUseCase.js';
import type { GetBillingStatusUseCase } from '../../src/modules/subscriptions/application/GetBillingStatusUseCase.js';
import type { SubscriptionService } from '../../src/modules/subscriptions/application/SubscriptionService.js';
import type { SubscriptionRepository } from '../../src/modules/subscriptions/domain/SubscriptionRepository.js';
import type { UsageDao } from '../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

const product = 'notes';
const account = 'owner';
const owner = { product_code: product, billing_account_id: 81 };

for (const driver of ['sqlite', 'pg'] as const) {
  (driver === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)(
    'Subscription period selection on ' + driver, function () {
      this.timeout(60_000);

      it('keeps the provider record intact while choosing current access across providers, portal and credits', async () => {
        const { first: db, cleanup } = await disposableDatabase(driver, process.env.INTEGRITY_DATABASE_URL);
        try {
          const container = createContainer();
          await container.unbind(TYPES.Knex);
          container.bind(TYPES.Knex).toConstantValue(db);
          const repository = container.get<SubscriptionRepository>(TYPES.SubscriptionRepository);
          const status = container.get<GetBillingStatusUseCase>(TYPES.GetBillingStatusUseCase);
          const entitlements = container.get<ResolveEntitlementsUseCase>(TYPES.ResolveEntitlementsUseCase);
          const admin = container.get<SubscriptionService>(TYPES.SubscriptionService);
          const usage = container.get<UsageDao>(TYPES.UsageDao);
          await db('billing_products').insert({ product_code: product, name: 'Notes' });
          await db('billing_accounts').insert({
            id: owner.billing_account_id, product_code: product, external_account_id: account, external_account_type: 'user'
          });
          const now = Date.now();
          const expired = new Date(now - 120_000);
          const future = new Date(now + 3_600_000);
          const apple = { ...owner, id: 1, plan_code: 'old', provider: 'apple', provider_environment: 'sandbox',
            provider_subscription_id: 'old-apple', status: 'active', raw_provider_status: 'active',
            current_period_start: new Date(now - 420_000),
            current_period_end: driver === 'sqlite' ? expired.toISOString() : expired, updated_at: new Date(now) };
          await db('billing_subscriptions').insert(apple);

          // Effective status changes without an expiry notification or a write to the subscription.
          const before = await db('billing_subscriptions').first();
          const lapsed = await status.execute(product, account);
          expect(lapsed).include({ subscriptionStatus: 'canceled', accessSource: 'free', planCode: null });
          expect(lapsed).not.to.have.property('periodExpired');
          expect(await entitlements.execute(product, account)).include({ planCode: 'free' });
          expect((await repository.findActiveForAccount(product, account))?.provider).equal(null);
          const detail = await repository.findById(1);
          expect(detail).include({ status: 'active', rawProviderStatus: 'active', periodExpired: true });
          expect(await repository.findByProvider('apple', 'old-apple', 'sandbox')).not.to.have.property('periodExpired');
          const listed = await admin.listRecent({ billingAccountId: 81, status: 'active' });
          expect(listed).length(1);
          expect(listed[0]).include({ id: 1, status: 'active', rawProviderStatus: 'active', periodExpired: true,
            currentPeriodEnd: expired.toISOString() });
          expect(await db('billing_subscriptions').first()).deep.equal(before);

          // Provider cancellation at period end and mapped Play grace periods
          // stay active through their signed end, including during a trial.
          for (const [provider, live, end] of [
            ['stripe', 'trialing', future], ['stripe', 'active', future],
            ['google_play', 'active', future], ['apple', 'active', null]
          ] as const) {
            const current = { ...owner, id: 2, plan_code: 'plus', provider,
              provider_subscription_id: 'valid-' + provider, status: live,
              raw_provider_status: provider === 'google_play' ? 'grace_period' : live,
              current_period_start: new Date(now - 10_000), current_period_end: end,
              cancel_at_period_end: provider === 'stripe', updated_at: new Date(now - 10_000) };
            await db('billing_subscriptions').insert(current);
            const expected = { provider, status: live, plan_code: 'plus' };
            expect(await repository.findStatusForAccount(product, account)).include(expected);
            expect(await repository.findActiveForAccount(product, account)).include(expected);
            const result = await status.execute(product, account);
            expect(result).include({ provider, planCode: 'plus', subscriptionStatus: live,
              cancelAtPeriodEnd: provider === 'stripe', accessSource: 'provider_subscription' });
            expect(await entitlements.execute(product, account)).include({ planCode: 'plus', subscriptionStatus: live });
            expect((await usage.summary(product, account, 'credits')).activeSubscription).include(expected);
            expect(await repository.findById(2)).include({ periodExpired: false, status: live });
            expect(await db('billing_subscriptions').where({ id: 1 }).first()).deep.equal(before);
            await db('billing_subscriptions').where({ id: 2 }).delete();
          }
          // A stale provider's ISO timestamp must not block a legitimate
          // delivery on SQLite, where text sorts above an epoch binding.
          if (driver === 'pg') await db.raw("select setval(pg_get_serial_sequence('billing_subscriptions', 'id'), 3)");
          const activation = await repository.applyLifecycleTransition({
            subscription: { billingAccountId: 81, productCode: product, planCode: 'plus', provider: 'stripe',
              providerSubscriptionId: 'new-paid', status: 'active', currentPeriodStart: new Date(now),
              currentPeriodEnd: future }, sourceTransactionId: 'new-payment'
          });
          expect(activation.subscriptionEntitled).equal(true);
          await db('billing_subscriptions').where({ provider_subscription_id: 'new-paid' }).delete();
          await db('billing_subscriptions').where({ id: 1 }).update({ status: 'trialing' });
          expect(await status.execute(product, account)).include({ subscriptionStatus: 'canceled', accessSource: 'free' });
          expect((await usage.summary(product, account, 'credits')).activeSubscription).equal(undefined);

          await db('billing_plan_access_grants').insert({
            ...owner, plan_code: 'replacement', grant_type: 'support', status: 'active',
            starts_at: new Date(now - 60_000), expires_at: future, reason_code: 'missed_subscription_period',
            idempotency_key: 'prior-service', created_by_subject: 'fixture'
          });
          expect(await status.execute(product, account)).include({
            accessSource: 'complimentary', planCode: 'replacement', provider: null
          });
          expect((await usage.summary(product, account, 'credits')).activeSubscription)
            .to.have.keys('current_period_start', 'current_period_end');
          expect(await repository.findById(1)).include({ periodExpired: true, status: 'trialing' });
        } finally {
          await cleanup();
        }
      });
    });
}
