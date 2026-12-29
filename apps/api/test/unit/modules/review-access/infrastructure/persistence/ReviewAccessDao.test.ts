import { expect } from 'chai';
import knex from 'knex';
import type { Knex } from 'knex';
import { ReviewAccessDao } from '../../../../../../src/modules/review-access/infrastructure/persistence/ReviewAccessDao.js';

describe('ReviewAccessDao', () => {
  let db: Knex;
  let dao: ReviewAccessDao;

  beforeEach(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('billing_accounts', (table) => {
      table.increments('id').primary();
      table.timestamp('deletion_requested_at').nullable();
    });
    await db.schema.createTable('billing_test_purchase_authorizations', (table) => {
      table.increments('id').primary();
      table.integer('billing_account_id').notNullable();
      table.string('product_code').notNullable();
      table.string('provider').notNullable();
      table.string('provider_environment').notNullable();
      table.string('provider_product_id').notNullable();
      table.string('purchase_kind').notNullable();
      table.timestamp('valid_from').notNullable();
      table.timestamp('expires_at').notNullable();
      table.string('status').notNullable();
      table.integer('max_distinct_transactions').notNullable();
      table.string('reason_code').notNullable().defaultTo('store_review');
    });
    await db.schema.createTable('billing_test_purchase_consumptions', (table) => {
      table.increments('id').primary();
      table.integer('authorization_id').notNullable();
      table.integer('billing_account_id').notNullable();
      table.string('provider').notNullable();
      table.string('provider_environment').notNullable();
      table.string('provider_product_id').notNullable();
      table.string('purchase_kind').notNullable();
      table.string('provider_transaction_key').notNullable();
      table.integer('purchase_id').nullable();
      table.integer('subscription_id').nullable();
      table.unique(['provider', 'provider_environment', 'provider_transaction_key']);
    });
    await db.schema.createTable('billing_purchases', (table) => {
      table.increments('id').primary();
      table.integer('billing_account_id').notNullable();
      table.string('product_code').notNullable();
      table.string('provider').notNullable();
      table.string('provider_environment').notNullable();
      table.string('provider_checkout_session_id').notNullable();
    });
    await db.schema.createTable('billing_subscriptions', (table) => {
      table.increments('id').primary();
      table.integer('billing_account_id').notNullable();
      table.string('product_code').notNullable();
      table.string('provider').notNullable();
      table.string('provider_environment').notNullable();
      table.string('provider_subscription_id').notNullable();
    });
    dao = new ReviewAccessDao(db);
  });

  afterEach(async () => db.destroy());

  it('makes retries idempotent, rejects cross-account replay, and enforces the persisted limit', async () => {
    const [authorizedAccountId] = await db('billing_accounts').insert({});
    const [otherAccountId] = await db('billing_accounts').insert({});
    await db('billing_test_purchase_authorizations').insert({
      billing_account_id: authorizedAccountId,
      product_code: 'example_notes',
      provider: 'apple',
      provider_environment: 'sandbox',
      provider_product_id: 'personal.monthly',
      purchase_kind: 'subscription',
      valid_from: new Date(Date.now() - 60_000),
      expires_at: new Date(Date.now() + 60_000),
      status: 'active',
      max_distinct_transactions: 1
    });
    const request = {
      billingAccountId: Number(authorizedAccountId),
      productCode: 'example_notes',
      provider: 'apple' as const,
      providerEnvironment: 'sandbox' as const,
      providerProductId: 'personal.monthly',
      purchaseKind: 'subscription' as const,
      providerTransactionKey: 'opaque-environment-scoped-hash'
    };

    const first = await dao.authorizeAndRecordTestPurchase(request);
    const retry = await dao.authorizeAndRecordTestPurchase(request);
    const replay = await dao.authorizeAndRecordTestPurchase({
      ...request,
      billingAccountId: Number(otherAccountId)
    });
    const overLimit = await dao.authorizeAndRecordTestPurchase({
      ...request,
      providerTransactionKey: 'another-opaque-hash'
    });

    expect(first).to.include({ authorized: true, alreadyConsumed: false });
    expect(retry).to.include({ authorized: true, alreadyConsumed: true });
    expect(first.consumptionId).to.be.a('number');
    expect(retry.consumptionId).to.equal(first.consumptionId);
    expect(replay.consumptionId).to.equal(null);
    expect(replay).to.include({ authorized: false, alreadyConsumed: true });
    expect(overLimit).to.include({ authorized: false, alreadyConsumed: false });
    expect(await db('billing_test_purchase_consumptions').count({ count: '*' }).first())
      .to.deep.include({ count: 1 });
  });

  it('uses a newer eligible authorization when an older matching authorization is exhausted', async () => {
    const [accountId] = await db('billing_accounts').insert({});
    const authorization = {
      billing_account_id: accountId,
      product_code: 'example_notes',
      provider: 'google_play',
      provider_environment: 'test',
      provider_product_id: 'personal_monthly',
      purchase_kind: 'subscription',
      valid_from: new Date(Date.now() - 60_000),
      status: 'active',
      max_distinct_transactions: 1
    };
    const [exhaustedAuthorizationId] = await db('billing_test_purchase_authorizations').insert({
      ...authorization,
      expires_at: new Date(Date.now() + 60_000)
    });
    const [eligibleAuthorizationId] = await db('billing_test_purchase_authorizations').insert({
      ...authorization,
      expires_at: new Date(Date.now() + 120_000)
    });
    await db('billing_test_purchase_consumptions').insert({
      authorization_id: exhaustedAuthorizationId,
      billing_account_id: accountId,
      provider: 'google_play',
      provider_environment: 'test',
      provider_product_id: 'personal_monthly',
      purchase_kind: 'subscription',
      provider_transaction_key: 'exhausted-transaction'
    });

    const result = await dao.authorizeAndRecordTestPurchase({
      billingAccountId: Number(accountId),
      productCode: 'example_notes',
      provider: 'google_play',
      providerEnvironment: 'test',
      providerProductId: 'personal_monthly',
      purchaseKind: 'subscription',
      providerTransactionKey: 'new-transaction'
    });

    expect(result).to.include({
      authorized: true,
      authorizationId: Number(eligibleAuthorizationId),
      alreadyConsumed: false
    });
    expect(await db('billing_test_purchase_consumptions').where({ authorization_id: eligibleAuthorizationId }).count({ count: '*' }).first())
      .to.deep.include({ count: 1 });
  });

  it('links a consumable to its exact purchase and makes identical retries idempotent', async () => {
    const fixture = await createAuthorizationFixture('consumable');
    const authorization = await dao.authorizeAndRecordTestPurchase(fixture.request);
    const [purchaseId] = await db('billing_purchases').insert({
      billing_account_id: fixture.accountId,
      product_code: fixture.request.productCode,
      provider: fixture.request.provider,
      provider_environment: fixture.request.providerEnvironment,
      provider_checkout_session_id: 'apple-transaction-1'
    });
    const input = {
      ...fixture.request,
      consumptionId: authorization.consumptionId!,
      fulfillment: {
        kind: 'purchase' as const,
        internalId: Number(purchaseId),
        providerResourceId: 'apple-transaction-1'
      }
    };

    expect(await dao.finalizeTestPurchaseConsumption(input)).to.equal('linked');
    expect(await dao.finalizeTestPurchaseConsumption(input)).to.equal('already_linked');
    expect(await db('billing_test_purchase_consumptions').where({ id: authorization.consumptionId }).first())
      .to.include({ purchase_id: Number(purchaseId), subscription_id: null });
  });

  it('links a subscription to its exact subscription record', async () => {
    const fixture = await createAuthorizationFixture('subscription');
    const authorization = await dao.authorizeAndRecordTestPurchase(fixture.request);
    const [subscriptionId] = await db('billing_subscriptions').insert({
      billing_account_id: fixture.accountId,
      product_code: fixture.request.productCode,
      provider: fixture.request.provider,
      provider_environment: fixture.request.providerEnvironment,
      provider_subscription_id: 'apple-original-transaction-1'
    });

    expect(await dao.finalizeTestPurchaseConsumption({
      ...fixture.request,
      consumptionId: authorization.consumptionId!,
      fulfillment: {
        kind: 'subscription',
        internalId: Number(subscriptionId),
        providerResourceId: 'apple-original-transaction-1'
      }
    })).to.equal('linked');
    expect(await db('billing_test_purchase_consumptions').where({ id: authorization.consumptionId }).first())
      .to.include({ purchase_id: null, subscription_id: Number(subscriptionId) });
  });

  it('still finalizes accepted work while deletion is waiting for reconciliation', async () => {
    const fixture = await createAuthorizationFixture('subscription');
    const authorization = await dao.authorizeAndRecordTestPurchase(fixture.request);
    const [subscriptionId] = await db('billing_subscriptions').insert({billing_account_id:fixture.accountId,
      product_code:fixture.request.productCode,provider:fixture.request.provider,
      provider_environment:fixture.request.providerEnvironment,provider_subscription_id:'accepted-chain'});
    await db('billing_accounts').where({id:fixture.accountId}).update({deletion_requested_at:new Date()});
    const input = {...fixture.request,consumptionId:authorization.consumptionId!,fulfillment:{kind:'subscription' as const,
      internalId:Number(subscriptionId),providerResourceId:'accepted-chain'}};
    expect(await dao.finalizeTestPurchaseConsumption(input)).equal('linked');
    expect(await dao.finalizeTestPurchaseConsumption(input)).equal('already_linked');
  });

  it('leaves a reserved consumption unlinked until fulfillment is finalized', async () => {
    const fixture = await createAuthorizationFixture('consumable');
    const authorization = await dao.authorizeAndRecordTestPurchase(fixture.request);

    expect(await db('billing_test_purchase_consumptions').where({ id: authorization.consumptionId }).first())
      .to.include({ purchase_id: null, subscription_id: null });
  });

  it('rejects mismatched and conflicting fulfillment references', async () => {
    const fixture = await createAuthorizationFixture('consumable');
    const authorization = await dao.authorizeAndRecordTestPurchase(fixture.request);
    const [purchaseId] = await db('billing_purchases').insert({
      billing_account_id: fixture.accountId,
      product_code: fixture.request.productCode,
      provider: fixture.request.provider,
      provider_environment: fixture.request.providerEnvironment,
      provider_checkout_session_id: 'apple-transaction-1'
    });
    const validInput = {
      ...fixture.request,
      consumptionId: authorization.consumptionId!,
      fulfillment: {
        kind: 'purchase' as const,
        internalId: Number(purchaseId),
        providerResourceId: 'apple-transaction-1'
      }
    };

    for (const mismatch of [
      { ...validInput, billingAccountId: fixture.accountId + 1 },
      { ...validInput, provider: 'google_play' as const },
      { ...validInput, providerEnvironment: 'test' as const },
      { ...validInput, productCode: 'another_product' },
      { ...validInput, providerProductId: 'another.product' },
      { ...validInput, providerTransactionKey: 'another-key' },
      { ...validInput, fulfillment: { ...validInput.fulfillment, providerResourceId: 'another-resource' } },
      {
        ...validInput,
        fulfillment: { kind: 'subscription' as const, internalId: 1, providerResourceId: 'apple-transaction-1' }
      }
    ]) {
      expect(await dao.finalizeTestPurchaseConsumption(mismatch)).to.equal('conflict');
    }

    expect(await dao.finalizeTestPurchaseConsumption(validInput)).to.equal('linked');
    expect(await dao.finalizeTestPurchaseConsumption({
      ...validInput,
      fulfillment: { ...validInput.fulfillment, internalId: Number(purchaseId) + 1 }
    })).to.equal('conflict');
  });

  it('converges concurrent identical finalizations on the same result', async () => {
    const fixture = await createAuthorizationFixture('consumable');
    const authorization = await dao.authorizeAndRecordTestPurchase(fixture.request);
    const [purchaseId] = await db('billing_purchases').insert({
      billing_account_id: fixture.accountId,
      product_code: fixture.request.productCode,
      provider: fixture.request.provider,
      provider_environment: fixture.request.providerEnvironment,
      provider_checkout_session_id: 'apple-transaction-concurrent'
    });
    const input = {
      ...fixture.request,
      consumptionId: authorization.consumptionId!,
      fulfillment: {
        kind: 'purchase' as const,
        internalId: Number(purchaseId),
        providerResourceId: 'apple-transaction-concurrent'
      }
    };

    const results = await Promise.all([
      dao.finalizeTestPurchaseConsumption(input),
      dao.finalizeTestPurchaseConsumption(input)
    ]);

    expect(results).to.have.members(['linked', 'already_linked']);
  });

  it('allows only one winner when concurrent finalizations propose different valid records', async () => {
    const fixture = await createAuthorizationFixture('consumable');
    const authorization = await dao.authorizeAndRecordTestPurchase(fixture.request);
    const purchaseRow = {
      billing_account_id: fixture.accountId,
      product_code: fixture.request.productCode,
      provider: fixture.request.provider,
      provider_environment: fixture.request.providerEnvironment,
      provider_checkout_session_id: 'apple-transaction-conflict'
    };
    const [firstPurchaseId] = await db('billing_purchases').insert(purchaseRow);
    const [secondPurchaseId] = await db('billing_purchases').insert(purchaseRow);
    const input = {
      ...fixture.request,
      consumptionId: authorization.consumptionId!,
      fulfillment: {
        kind: 'purchase' as const,
        internalId: Number(firstPurchaseId),
        providerResourceId: 'apple-transaction-conflict'
      }
    };

    const results = await Promise.all([
      dao.finalizeTestPurchaseConsumption(input),
      dao.finalizeTestPurchaseConsumption({
        ...input,
        fulfillment: { ...input.fulfillment, internalId: Number(secondPurchaseId) }
      })
    ]);

    expect(results.filter((result) => result === 'linked')).to.have.length(1);
    expect(results.filter((result) => result === 'conflict')).to.have.length(1);
  });

  async function createAuthorizationFixture(purchaseKind: 'consumable' | 'subscription') {
    const [accountId] = await db('billing_accounts').insert({});
    const providerProductId = purchaseKind === 'subscription' ? 'personal.monthly' : 'credits.500';
    await db('billing_test_purchase_authorizations').insert({
      billing_account_id: accountId,
      product_code: 'example_notes',
      provider: 'apple',
      provider_environment: 'sandbox',
      provider_product_id: providerProductId,
      purchase_kind: purchaseKind,
      valid_from: new Date(Date.now() - 60_000),
      expires_at: new Date(Date.now() + 60_000),
      status: 'active',
      max_distinct_transactions: 5
    });
    return {
      accountId: Number(accountId),
      request: {
        billingAccountId: Number(accountId),
        productCode: 'example_notes',
        provider: 'apple' as const,
        providerEnvironment: 'sandbox' as const,
        providerProductId,
        purchaseKind,
        providerTransactionKey: `opaque-${purchaseKind}-key`
      }
    };
  }
});
