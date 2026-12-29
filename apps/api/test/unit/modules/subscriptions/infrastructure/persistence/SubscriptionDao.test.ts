import { expect } from 'chai';
import sinon from 'sinon';
import knex from 'knex';
import type { Knex } from 'knex';
import { SubscriptionDao } from '../../../../../../src/modules/subscriptions/infrastructure/persistence/SubscriptionDao.js';
import {
  ConflictingActiveSubscriptionError,
  ProviderSubscriptionEnvironmentConflictError
} from '../../../../../../src/modules/subscriptions/domain/SubscriptionRepository.js';

describe('SubscriptionDao', () => {
  let db: Knex;
  let dao: SubscriptionDao;

  beforeEach(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.raw('PRAGMA foreign_keys = ON');
    await db.schema.createTable('billing_accounts', (table) => {
      table.increments('id').primary();
      table.string('product_code').notNullable();
      table.string('external_account_id').notNullable();
      table.timestamp('deleted_at');
    });
    await db.schema.createTable('billing_subscriptions', (table) => {
      table.increments('id').primary();
      table.integer('billing_account_id').notNullable().references('id').inTable('billing_accounts').onDelete('CASCADE');
      table.string('product_code').notNullable();
      table.string('plan_code').notNullable();
      table.string('provider').notNullable();
      table.string('provider_environment');
      table.string('provider_subscription_id').notNullable();
      table.string('status').notNullable();
      table.timestamp('current_period_start');
      table.timestamp('current_period_end');
      table.boolean('cancel_at_period_end').notNullable().defaultTo(false);
      table.string('raw_provider_status');
      table.text('metadata_json').notNullable().defaultTo('{}');
      table.timestamp('updated_at').notNullable().defaultTo(db.fn.now());
      table.unique(['provider', 'provider_subscription_id']);
    });
    await db.schema.createTable('lifecycle_events', (table) => {
      table.increments('id').primary();
      table.string('source_transaction_id').notNullable().unique();
    });
    await db('billing_accounts').insert({ id: 1, product_code: 'example_notes', external_account_id: 'user-1' });
    dao = new SubscriptionDao(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('uses the same exclusive cutoff for ISO, millisecond and legacy second timestamps', async () => {
    const now = Date.parse('2026-12-28T12:00:00Z');
    const clock = sinon.useFakeTimers({ now, toFake: ['Date'] });
    try {
      const shared = { billing_account_id: 1, product_code: 'example_notes', plan_code: 'plus' };
      await db('billing_subscriptions').insert([
        { ...shared, provider: 'apple', provider_subscription_id: 'old', status: 'active',
          current_period_end: now, updated_at: new Date(now) },
        { ...shared, provider: 'stripe', provider_subscription_id: 'new', status: 'trialing',
          current_period_end: (now + 60_000) / 1000, updated_at: new Date(now - 60_000) }
      ]);
      for (const cutoff of [now, now / 1000, new Date(now).toISOString()]) {
        await db('billing_subscriptions').where({ provider: 'apple' }).update({ current_period_end: cutoff });
        expect(await dao.findStatusForAccount('example_notes', 'user-1')).include({ provider: 'stripe', status: 'trialing' });
        expect(await dao.findActiveForAccount('example_notes', 'user-1')).include({ provider: 'stripe' });
      }
      clock.setSystemTime(now + 60_000);
      expect((await dao.findActiveForAccount('example_notes', 'user-1'))?.provider).equal(null);
    } finally { clock.restore(); }
  });

  it('keeps active ahead of trialing and rejects non-granting or unrelated provider rows', async () => {
    const shared = { billing_account_id: 1, product_code: 'example_notes', plan_code: 'plus',
      status: 'active', current_period_end: null };
    await db('billing_subscriptions').insert([
      { ...shared, provider: 'google_play', provider_subscription_id: 'current' },
      { ...shared, provider: 'stripe', provider_subscription_id: 'trial', status: 'trialing' },
      { ...shared, provider: 'stripe', provider_subscription_id: 'invoice', status: 'past_due' },
      { ...shared, provider: 'apple', provider_subscription_id: 'other', product_code: 'other' }
    ]);
    expect(await dao.findStatusForAccount('example_notes', 'user-1')).include({ provider: 'google_play' });
    expect(await dao.findActiveForAccount('example_notes', 'user-1')).include({ provider: 'google_play' });
    await db('billing_subscriptions').whereIn('provider_subscription_id', ['current', 'trial']).delete();
    expect(await dao.findStatusForAccount('example_notes', 'user-1')).include({ status: 'past_due' });
    expect((await dao.findActiveForAccount('example_notes', 'user-1'))?.provider).equal(null);
  });

  it('fails explicitly when a provider subscription references a missing billing account', async () => {
    let thrown: unknown;
    try {
      await dao.applyLifecycleTransition({
        sourceTransactionId: 'tx-missing-account',
        subscription: {
          provider: 'stripe',
          providerSubscriptionId: 'sub_stale',
          billingAccountId: 999,
          productCode: 'example_notes',
          planCode: 'personal_monthly',
          status: 'active',
          cancelAtPeriodEnd: false,
          metadata: { billing_account_id: '1' }
        }
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).to.be.instanceOf(Error);
    expect((thrown as Error).message).to.equal(
      'Provider subscription stripe/sub_stale references a missing Billing account.'
    );
  });

  it('emits activation only for an actual non-entitled to entitled transition', async () => {
    const activated = await dao.applyLifecycleTransition(
      lifecycleInput('tx-active-1', 'active', '2026-08-01T00:00:00.000Z'),
      async (transaction) => {
        const [id] = await transaction('lifecycle_events').insert({ source_transaction_id: 'tx-active-1' });
        return { eventId: String(id), created: true };
      }
    );

    let callbackCalled = false;
    const renewal = await dao.applyLifecycleTransition(
      lifecycleInput('tx-renewal-2', 'active', '2026-09-01T00:00:00.000Z'),
      async () => {
        callbackCalled = true;
        return { eventId: 'unexpected', created: true };
      }
    );

    expect(activated).to.include({ subscriptionEntitled: true, activated: true, stale: false });
    expect(activated.activationEventId).not.to.equal(null);
    expect(renewal).to.deep.include({ subscriptionEntitled: true, activated: false, activationEventId: null });
    expect(callbackCalled).to.equal(false);
    expect(await db('lifecycle_events').count<{ count: number }[]>({ count: '*' }).first()).to.deep.include({ count: 1 });
  });

  it('persists the provider current-period key for authoritative grant classification', async () => {
    const baseline = lifecycleInput('latest-order-hash', 'active', '2026-08-01T00:00:00.000Z');
    const input = {
      ...baseline,
      subscription: { ...baseline.subscription, currentPeriodKey: 'latest-order-hash' }
    };

    await dao.applyLifecycleTransition(input);

    const stored = await db('billing_subscriptions')
      .where({ provider_subscription_id: 'original-subscription-1' })
      .first();
    const metadata = JSON.parse(String(stored.metadata_json)) as Record<string, unknown>;
    expect(metadata.currentPeriodKey).to.equal('latest-order-hash');
    expect(metadata.sourceTransactionId).to.equal('latest-order-hash');
  });

  it('canonicalizes a legacy Stripe environment while applying a cancellation update', async () => {
    await db('billing_subscriptions').insert({
      billing_account_id: 1,
      product_code: 'example_notes',
      plan_code: 'personal_monthly',
      provider: 'stripe',
      provider_environment: null,
      provider_subscription_id: 'stripe-subscription-1',
      status: 'active',
      cancel_at_period_end: false
    });

    const result = await dao.applyLifecycleTransition({
      sourceTransactionId: 'stripe-cancel-update-1',
      subscription: {
        provider: 'stripe',
        providerEnvironment: 'default',
        providerSubscriptionId: 'stripe-subscription-1',
        billingAccountId: 1,
        productCode: 'example_notes',
        planCode: 'personal_monthly',
        status: 'active',
        currentPeriodEnd: new Date('2026-09-01T00:00:00.000Z'),
        cancelAtPeriodEnd: true,
        authoritative: true
      }
    });

    const rows = await db('billing_subscriptions').where({
      provider: 'stripe',
      provider_subscription_id: 'stripe-subscription-1'
    });
    expect(result).to.include({ status: 'active', subscriptionEntitled: true, stale: false });
    expect(rows).to.have.length(1);
    expect(rows[0]).to.include({ provider_environment: 'default', cancel_at_period_end: 1 });
  });

  it('rejects a true provider environment conflict without changing the stored subscription', async () => {
    await db('billing_subscriptions').insert({
      billing_account_id: 1,
      product_code: 'example_notes',
      plan_code: 'personal_monthly',
      provider: 'apple',
      provider_environment: 'sandbox',
      provider_subscription_id: 'apple-subscription-1',
      status: 'active',
      cancel_at_period_end: false
    });

    let thrown: unknown;
    try {
      await dao.applyLifecycleTransition({
        sourceTransactionId: 'apple-production-update-1',
        subscription: {
          provider: 'apple',
          providerEnvironment: 'production',
          providerSubscriptionId: 'apple-subscription-1',
          billingAccountId: 1,
          productCode: 'example_notes',
          planCode: 'personal_monthly',
          status: 'canceled',
          cancelAtPeriodEnd: false,
          authoritative: true
        }
      });
    } catch (error) {
      thrown = error;
    }

    const stored = await db('billing_subscriptions').where({
      provider: 'apple',
      provider_subscription_id: 'apple-subscription-1'
    }).first();
    expect(thrown).to.be.instanceOf(ProviderSubscriptionEnvironmentConflictError);
    expect(stored).to.include({ provider_environment: 'sandbox', status: 'active' });
  });

  it('does not activate expired history and permits one later genuine reactivation', async () => {
    const expired = await dao.applyLifecycleTransition(
      lifecycleInput('tx-expired', 'canceled', '2026-07-01T00:00:00.000Z')
    );
    let activationCount = 0;
    const reactivated = await dao.applyLifecycleTransition(
      lifecycleInput('tx-reactivated', 'trialing', '2026-09-01T00:00:00.000Z'),
      async (transaction) => {
        activationCount += 1;
        const [id] = await transaction('lifecycle_events').insert({ source_transaction_id: 'tx-reactivated' });
        return { eventId: String(id), created: true };
      }
    );
    await dao.applyLifecycleTransition(
      lifecycleInput('tx-reactivated', 'trialing', '2026-09-01T00:00:00.000Z'),
      async () => {
        activationCount += 1;
        return { eventId: 'unexpected', created: true };
      }
    );

    expect(expired).to.include({ subscriptionEntitled: false, activated: false });
    expect(reactivated).to.include({ subscriptionEntitled: true, activated: true });
    expect(activationCount).to.equal(1);
  });

  it('rejects an older historical transaction without replacing newer state', async () => {
    await dao.applyLifecycleTransition(lifecycleInput('tx-newer', 'active', '2026-09-01T00:00:00.000Z'));
    const stale = await dao.applyLifecycleTransition(lifecycleInput('tx-older', 'canceled', '2026-08-01T00:00:00.000Z'));
    const stored = await db('billing_subscriptions').where({ provider_subscription_id: 'original-subscription-1' }).first();

    expect(stale).to.include({ stale: true, status: 'active', subscriptionEntitled: true, activated: false });
    expect(stored.status).to.equal('active');
  });

  it('rolls back the subscription transition when activation persistence fails', async () => {
    let thrown: unknown;
    try {
      await dao.applyLifecycleTransition(
        lifecycleInput('tx-failed', 'active', '2026-09-01T00:00:00.000Z'),
        async (transaction) => {
          await transaction('lifecycle_events').insert({ source_transaction_id: 'tx-failed' });
          throw new Error('event insert failed');
        }
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).to.be.instanceOf(Error);
    expect(await db('billing_subscriptions').where({ provider_subscription_id: 'original-subscription-1' }).first()).to.equal(undefined);
    expect(await db('lifecycle_events').where({ source_transaction_id: 'tx-failed' }).first()).to.equal(undefined);
  });

  it('blocks a second current subscription but ignores an expired stale active row', async () => {
    await db('billing_subscriptions').insert({
      billing_account_id: 1,
      product_code: 'example_notes',
      plan_code: 'personal_monthly',
      provider: 'stripe',
      provider_subscription_id: 'web-subscription',
      status: 'active',
      current_period_end: new Date(Date.now() + 60_000)
    });
    let thrown: unknown;
    try {
      await dao.applyLifecycleTransition({
        ...lifecycleInput('tx-play-conflict', 'active', '2099-09-01T00:00:00.000Z'),
        subscription: {
          ...lifecycleInput('tx-play-conflict', 'active', '2099-09-01T00:00:00.000Z').subscription,
          provider: 'google_play',
          providerSubscriptionId: 'play-token-hash'
        }
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).to.be.instanceOf(ConflictingActiveSubscriptionError);

    await db('billing_subscriptions').where({ provider_subscription_id: 'web-subscription' }).update({
      current_period_end: new Date(Date.now() - 60_000)
    });
    const accepted = await dao.applyLifecycleTransition({
      ...lifecycleInput('tx-play-after-expiry', 'active', '2099-09-01T00:00:00.000Z'),
      subscription: {
        ...lifecycleInput('tx-play-after-expiry', 'active', '2099-09-01T00:00:00.000Z').subscription,
        provider: 'google_play',
        providerSubscriptionId: 'play-token-hash'
      }
    });
    expect(accepted.subscriptionEntitled).to.equal(true);
  });

  it('retires a linked Google Play predecessor only after the replacement is entitled', async () => {
    await dao.applyLifecycleTransition({
      ...lifecycleInput('tx-old-play', 'active', '2099-09-01T00:00:00.000Z'),
      subscription: {
        ...lifecycleInput('tx-old-play', 'active', '2099-09-01T00:00:00.000Z').subscription,
        provider: 'google_play',
        providerSubscriptionId: 'old-play-token'
      }
    });
    const replacement = {
      ...lifecycleInput('tx-new-play-pending', 'incomplete', '2099-10-01T00:00:00.000Z'),
      subscription: {
        ...lifecycleInput('tx-new-play-pending', 'incomplete', '2099-10-01T00:00:00.000Z').subscription,
        provider: 'google_play',
        providerSubscriptionId: 'new-play-token',
        replacesProviderSubscriptionId: 'old-play-token'
      }
    };
    await dao.applyLifecycleTransition(replacement);
    expect((await db('billing_subscriptions').where({ provider_subscription_id: 'old-play-token' }).first()).status).to.equal('active');

    await dao.applyLifecycleTransition({
      ...replacement,
      sourceTransactionId: 'tx-new-play-active',
      subscription: { ...replacement.subscription, status: 'active', authoritative: true }
    });
    expect((await db('billing_subscriptions').where({ provider_subscription_id: 'old-play-token' }).first()).status).to.equal('canceled');
  });
});

function lifecycleInput(sourceTransactionId: string, status: string, periodEnd: string) {
  return {
    sourceTransactionId,
    subscription: {
      provider: 'apple',
      providerSubscriptionId: 'original-subscription-1',
      billingAccountId: 1,
      productCode: 'example_notes',
      planCode: 'personal_monthly',
      status,
      currentPeriodStart: new Date('2026-07-01T00:00:00.000Z'),
      currentPeriodEnd: new Date(periodEnd),
      cancelAtPeriodEnd: false,
      rawProviderStatus: status
    }
  };
}
