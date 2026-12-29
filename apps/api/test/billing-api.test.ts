import { expect } from 'chai';
import { managed } from './fixtures/storeProfile.js';
import { SignJWT, decodeJwt, exportJWK, generateKeyPair } from 'jose';
import sinon from 'sinon';
import type Stripe from 'stripe';
import type { AppleTransactionService } from '../src/modules/apple/application/AppleTransactionService.js';
import { HttpError } from '../src/http/errors.js';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { configService, createBillingApiConfigService } from '../src/config.js';
import { db, stringifyJson } from '../src/db/knex.js';
import { AccountDao } from '../src/modules/accounts/infrastructure/persistence/AccountDao.js';
import { PurchaseDao } from '../src/modules/purchases/infrastructure/persistence/PurchaseDao.js';
import { buildIdentity } from '../src/hosting/BuildIdentity.js';
import { googlePlayAuthorityReadiness } from '../src/modules/google-play/infrastructure/publisher/GooglePlayAuthorityReadiness.js';
import { drainState } from '../src/hosting/DrainState.js';
import { container } from '../src/di/inversify.config.js';
import { TYPES } from '../src/di/types.js';
import type { AccountDeletionRecoveryService } from '../src/modules/accounts/application/AccountDeletionRecoveryService.js';
import { BillingProviderRegistryImpl } from '../src/modules/providers/infrastructure/BillingProviderRegistryImpl.js';
import { StripeProviderAdapter } from '../src/modules/providers/infrastructure/stripe/StripeProviderAdapter.js';

const app = createApp();

async function resetDb() {
  await db.migrate.rollback(undefined, true);
  await db.migrate.latest();
}

describe('billing api', () => {
  beforeEach(async function () {
    this.timeout(10_000);
    await resetDb();
  });

  after(async () => {
    await db.destroy();
  });

  it('reports the lifetime used to issue each local service token', async function () {
    this.timeout(10_000);
    const clientId = 'journal_service';
    const scope = 'billing.plans.read';
    await db('billing_products').insert({ product_code: 'journal', name: 'Journal' });
    const client = await request(app).post('/admin/service-clients').set('x-billing-admin', 'dev-admin-token')
      .send({ clientId, productCode: 'journal', allowedScopes: [scope] }).expect(201);
    const sandbox = sinon.createSandbox();
    try {
      const lifetime = sandbox.stub(configService, 'getNumber').callThrough().withArgs('auth.local.tokenTtlSeconds');
      for (const seconds of [900, 30, 1800]) {
        lifetime.returns(seconds);
        const { body } = await request(app).post('/oauth/token').type('form').send({
          grant_type: 'client_credentials', client_id: clientId, client_secret: client.body.clientSecret, scope
        }).expect(200);
        const claims = decodeJwt(body.access_token);
        expect(body.expires_in).to.equal(seconds);
        expect(claims.exp).to.equal(claims.iat! + seconds);
      }
    } finally {
      sandbox.restore();
    }
  });

  it('blocks local issuance and unexpired local tokens when local service auth is removed', async function () {
    this.timeout(10_000);
    const clientId = 'journal_service';
    const scope = 'billing.plans.read';
    await db('billing_products').insert({ product_code: 'journal', name: 'Journal' });
    const client = await request(app).post('/admin/service-clients').set('x-billing-admin', 'dev-admin-token')
      .send({ clientId, productCode: 'journal', allowedScopes: [scope] }).expect(201);
    const issue = () => request(app).post('/oauth/token').type('form').send({
      grant_type: 'client_credentials', client_id: clientId, client_secret: client.body.clientSecret, scope
    });
    const sandbox = sinon.createSandbox();
    try {
      const providers = sandbox.stub(configService, 'getStringArray').callThrough().withArgs('auth.providers');
      const select = (value: string) => providers.returns(createBillingApiConfigService({
        NODE_ENV: 'test', BILLING_AUTH_PROVIDERS: value
      }).getStringArray('auth.providers'));
      sandbox.stub(configService, 'getBoolean').callThrough().withArgs('entra.enabled').returns(false);
      select('local');
      const { body } = await issue().expect(200);
      const read = () => request(app).get('/internal/plans').set('authorization', 'Bearer ' + body.access_token);
      await read().expect(200);

      // Disabling Entra must never implicitly re-enable local service authentication.
      select('entra');
      const disabled = await issue().expect(401);
      expect(disabled.body).not.to.have.property('access_token');
      await read().expect(401);
      providers.returns([]);
      await issue().expect(401);
      await read().expect(401);

      select('local, entra');
      await issue().expect(200);
      await read().expect(200);
    } finally {
      sandbox.restore();
    }
  });

  for (const issuer of ['local', 'entra'] as const) {
    it(`checks the optional expected product after ${issuer} authentication and before reads and mutations`, async function () {
      this.timeout(10_000);
      const product = 'example_boards';
      const clientId = 'boards_service';
      const scopes = ['billing.plans.read', 'billing.accounts.delete', 'billing.usage.write'];
      const header = 'X-Billing-Expected-Product';
      const sandbox = sinon.createSandbox();
      await db('billing_products').insert([
        { product_code: product, name: 'Example Boards' },
        { product_code: 'other_product', name: 'Other Product' }
      ]);

      try {
        let accessToken: string;
        const providers = sandbox.stub(configService, 'getStringArray').callThrough().withArgs('auth.providers');
        providers.returns([issuer]);
        if (issuer === 'local') {
          const client = await request(app).post('/admin/service-clients').set('x-billing-admin', 'dev-admin-token')
            .send({ clientId, productCode: product, allowedScopes: scopes }).expect(201);
          const token = await request(app).post('/oauth/token').type('form').send({
            grant_type: 'client_credentials', client_id: clientId, client_secret: client.body.clientSecret, scope: scopes.join(' ')
          }).expect(200);
          accessToken = token.body.access_token;
        } else {
          const tenant = 'example-tenant';
          const audience = 'api://example-billing';
          sandbox.stub(configService, 'getBoolean').callThrough().withArgs('entra.enabled').returns(true);
          sandbox.stub(configService, 'getOptionalString').callThrough().withArgs('entra.tenantId').returns(tenant);
          sandbox.stub(configService, 'getString').callThrough().withArgs('entra.audience').returns(audience);
          await db('billing_service_identities').insert({
            issuer, external_client_id: clientId, display_name: 'Boards service', product_code: product,
            allowed_scopes_json: stringifyJson(scopes)
          });
          const { publicKey, privateKey } = await generateKeyPair('RS256');
          const kid = 'example-key';
          const jwk = { ...await exportJWK(publicKey), kid };
          sandbox.stub(globalThis, 'fetch').callsFake(async url => {
            expect(String(url)).equal(`https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`);
            return Response.json({ keys: [jwk] });
          });
          accessToken = await new SignJWT({ azp: clientId, roles: scopes, product_code: 'other_product' })
            .setProtectedHeader({ alg: 'RS256', kid }).setIssuedAt().setExpirationTime('5m')
            .setIssuer(`https://login.microsoftonline.com/${tenant}/v2.0`).setAudience(audience).sign(privateKey);
        }

        const authorization = `Bearer ${accessToken}`;
        const plans = '/internal/plans';
        const operation = '/internal/accounts/disposable/deletions/example-operation';
        const payload = { accountType: 'user' };
        await request(app).get(plans).set(header, 'other_product').expect(401);
        const denied = await request(app).get('/internal/entitlements/disposable')
          .set('authorization', authorization).set(header, 'other_product').expect(403);
        expect(denied.body.code).equal('billing_service_scope_missing');

        for (const value of ['other_product', '', product.toUpperCase(), [product, product], [product, 'other_product'], product + ', ' + product]) {
          const headers = { authorization, [header]: value };
          const read = await request(app).get(plans).set(headers).expect(403);
          const write = await request(app).post(operation).set(headers).send(payload).expect(403);
          expect(read.body.code).equal('billing_service_product_mismatch');
          expect(write.body.code).equal('billing_service_product_mismatch');
        }
        expect(await db('billing_account_deletions')).have.length(0);
        expect(await db('billing_provider_operations')).have.length(0);
        const reserve = '/internal/accounts/disposable/mutations/d2bfe7bb-d4a1-4a81-98ec-39fe853db415/Reserve';
        const tracked = await request(app).post(reserve).set('authorization', authorization)
          .set(header, 'other_product').send(payload).expect(403);
        expect(tracked.body.code).equal('billing_service_product_mismatch');
        expect(await db('billing_mutation_receipts')).have.length(0);

        const unpinned = await request(app).get(plans).set('authorization', authorization).expect(200);
        expect(unpinned.body.productCode).equal(product);
        const pinned = await request(app).get(plans).set('authorization', authorization).set(header, product).expect(200);
        expect(pinned.body).deep.equal(unpinned.body);
        await request(app).post(operation).set('authorization', authorization).set(header, product).send(payload).expect(202);
        expect((await db('billing_account_deletions').first()).product_code).equal(product);
        if (issuer === 'entra') {
          providers.returns(['local']);
          await request(app).get(plans).set('authorization', authorization).expect(401);
          providers.returns(['local', 'entra']);
          await request(app).get(plans).set('authorization', authorization).set(header, product).expect(200);
        }
      } finally {
        sandbox.restore();
      }
    });
  }

  it('mounts durable deletion behind service auth and joins legacy work through explicit product confirmation', async () => {
    await db('billing_products').insert({ product_code: 'deletion_fixture', name: 'Deletion fixture' });

    const client = await request(app).post('/admin/service-clients').set('x-billing-admin', 'dev-admin-token')
      .send({
        clientId: 'deletion_fixture_backend',
        productCode: 'deletion_fixture',
        allowedScopes: ['billing.accounts.delete']
      }).expect(201);

    const token = await request(app).post('/oauth/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: 'deletion_fixture_backend',
      client_secret: client.body.clientSecret,
      scope: 'billing.accounts.delete'
    }).expect(200);

    const authorization = `Bearer ${token.body.access_token}`;
    const legacy = '/internal/accounts/disposable/deletion';

    await request(app).post(legacy).send({ accountType: 'user' }).expect(401);

    const pending = await request(app).post(legacy).set('authorization', authorization).send({ accountType: 'user' }).expect(409);

    expect(pending.body.code).equal('account_deletion_in_progress');

    const canonical = (await db('billing_account_deletions').first()).operation_id;

    const accepted = await request(app).post('/internal/accounts/disposable/deletions/modern-id')
      .set('authorization', authorization).send({ accountType: 'user' }).expect(202);

    expect(accepted.body.operationId).equal(canonical);
    expect(accepted.headers['retry-after']).equal('30');

    const route = `/internal/accounts/disposable/deletions/${canonical}`;

    await request(app).get(route).expect(401);
    await request(app).get(`/internal/accounts/foreign/deletions/${canonical}`).set('authorization', authorization).expect(404);
    await request(app).post(route + '/confirm').set('authorization', authorization).send({}).expect(409);

    const recovery = container.get<AccountDeletionRecoveryService>(TYPES.AccountDeletionRecoveryService);
    let state: string = 'pending';

    for (let attempt = 0; attempt < 8 && state === 'pending'; attempt++)
      state = await recovery.process(canonical);

    expect(state).equal('ready');

    const ready = await request(app).get(route + '?includeResultDetails=true').set('authorization', authorization).expect(200);

    expect(ready.body.status).equal('ready_for_product_confirmation');
    expect(ready.body.resultDetails).deep.include({ accountId: 'disposable', productCode: 'deletion_fixture', deleted: true });
    expect(ready.body.resultDetails.canceledSubscriptions).deep.equal([]);

    await request(app).post(legacy).set('authorization', authorization).send({ accountType: 'user' }).expect(409);
    await request(app).post(route + '/confirm').set('authorization', authorization).send({}).expect(200);

    const completed = await request(app).post(legacy).set('authorization', authorization).send({ accountType: 'user' }).expect(200);

    expect(completed.body).deep.equal(ready.body.resultDetails);
    expect(await db('billing_account_deletions')).have.length(1);
    expect(await db('billing_provider_operations')).have.length(0);
  });

  for (const [status, code] of [[400, 'apple_account_binding_mismatch'], [403, 'test_purchase_not_authorized']] as const) {
    it(`authenticates tracked mutations, preserves ${code} and fences late execution`, async () => {
      await db('billing_products').insert({ product_code: 'receipt_fixture', name: 'Receipt fixture' });
      const scopes = ['billing.checkout.create', 'billing.accounts.delete'];
      const client = await request(app).post('/admin/service-clients').set('x-billing-admin', 'dev-admin-token')
        .send({ clientId: 'receipt_backend', productCode: 'receipt_fixture', allowedScopes: scopes }).expect(201);
      const token = await request(app).post('/oauth/token').type('form').send({
        grant_type: 'client_credentials', client_id: 'receipt_backend', client_secret: client.body.clientSecret,
        scope: scopes.join(' ')
      }).expect(200);
      const authorization = `Bearer ${token.body.access_token}`;
      const route = '/internal/accounts/one/mutations/d2bfe7bb-d4a1-4a81-98ec-39fe853db415/Apple';
      const payload = { accountType: 'user', signedTransactionInfo: 'fixture-only' };
      await request(app).post(route).send(payload).expect(401);
      await request(app).post(route).set('authorization', authorization).send({ ...payload, accountId: 'other' }).expect(400);
      expect(await db('billing_mutation_receipts')).have.length(0);
      const apple = container.get<AppleTransactionService>(TYPES.AppleTransactionService);
      const verify = sinon.stub(apple, 'verify').rejects(new HttpError(status, 'Rejected', 'Before fulfillment', code));
      try {
        const rejected = await request(app).post(route).set('authorization', authorization).send(payload).expect(status);
        expect(rejected.body.code).equal(code);
        const receipt = await request(app).post(route + '/reconcile').set('authorization', authorization).send({}).expect(200);
        expect(receipt.body).include({ accountId: 'one', kind: 'Apple', state: 'rejected' });
        expect(await db('billing_mutation_receipts').first()).include({ product_code: 'receipt_fixture', failure_code: code });
        await request(app).post(route).set('authorization', authorization).send(payload).expect(409);
        sinon.assert.calledOnce(verify);
        const late = route.replace('d2bfe7bb', 'a2bfe7bb');
        const absent = await request(app).post(late + '/reconcile').set('authorization', authorization).send({}).expect(200);
        expect(absent.body.state).equal('not_admitted');
        await request(app).post(late).set('authorization', authorization).send(payload).expect(409);
        sinon.assert.calledOnce(verify);
        await request(app).post(route.replace('/Apple', '/Reserve')).set('authorization', authorization).send({}).expect(403);
      } finally { verify.restore(); }
    });
  }

  it('authenticates historical finish acknowledgements as uncached reads without creating mutation receipts', async () => {
    await db('billing_products').insert({product_code:'completion_fixture',name:'Completion fixture'});
    const client=await request(app).post('/admin/service-clients').set('x-billing-admin','dev-admin-token')
      .send({clientId:'completion_backend',productCode:'completion_fixture',allowedScopes:['billing.checkout.create','billing.status.read']}).expect(201);
    const authenticate=async(scope:string)=>(await request(app).post('/oauth/token').type('form').send({
      grant_type:'client_credentials',client_id:'completion_backend',client_secret:client.body.clientSecret,scope}).expect(200)).body.access_token as string;
    const route='/internal/apple/transactions/resolve',payload={accountId:'41',signedTransactionInfo:'fixture-proof',productCode:'untrusted'};
    await request(app).post(route).send(payload).expect(401);
    await request(app).post(route).set('authorization','Bearer '+await authenticate('billing.status.read')).send(payload).expect(403);
    const authorization='Bearer '+await authenticate('billing.checkout.create');
    const result={version:1,disposition:'historical_delivery_acknowledged',finishAllowed:true,subscriptionState:'expired',accountScope:'41',
      transactionId:'served-period',environment:'sandbox' as const,productId:'personal',productType:'Auto-Renewable Subscription'};
    const apple=container.get<AppleTransactionService>(TYPES.AppleTransactionService),resolve=sinon.stub(apple,'resolve').resolves(result);
    const verify=sinon.stub(apple,'verify').rejects(Error('A status read must not fulfill a purchase'));
    try {
      for(let retry=0;retry<2;retry++) {
        const response=await request(app).post(route).set('authorization',authorization).send(payload).expect(200);
        expect(response.body).deep.equal(result);
        expect(response.headers['cache-control']).equal('no-store');
      }
      expect(resolve.alwaysCalledWithExactly('completion_fixture','41','fixture-proof')).equal(true);
      expect(verify.called).equal(false);
      for(const table of ['billing_mutation_receipts','billing_provider_operations','billing_credit_grants','billing_apple_deliveries'])
        expect(await db(table)).length(0);
    } finally {resolve.restore();verify.restore();}
  });

  it('rejects draining requests with a traced uncached problem before accepting work', async () => {
    const requestId = '83e45840-e94e-4d88-9f35-12eb79382632';
    drainState.draining = true;
    try {
      for (const path of ['/health', '/stripe/webhook', '/internal/usage/commit']) {
        const response = await request(app).post(path + '?private=not-for-errors')
          .set('x-request-id', requestId).set('Origin', 'http://localhost:5173')
          .set('Content-Type', 'application/json').send('deliberately-invalid-json').expect(503);
        expect(response.headers['retry-after']).to.equal('30');
        expect(response.headers['cache-control']).to.equal('no-store');
        expect(response.headers['x-request-id']).to.equal(requestId);
        expect(response.headers['access-control-expose-headers']).to.include('Retry-After');
        expect(response.body).to.include({ status: 503, code: 'billing_draining', traceId: requestId, instance: path });
        expect(JSON.stringify(response.body)).not.to.include('not-for-errors');
      }
      expect(await db('billing_provider_events')).to.have.length(0);
      expect(await db('billing_jobs')).to.have.length(0);
    } finally { drainState.draining = false; }
    await request(app).get('/health').expect(200);
  });

  it('adds non-cacheable image identity without changing health semantics', async () => {
    const releaseId = '1234567890abcdef1234567890abcdef';
    const stub = sinon.stub(buildIdentity, 'releaseId').value(releaseId);
    const previous = googlePlayAuthorityReadiness.status;
    try {
      googlePlayAuthorityReadiness.set('not_requested');
      const healthy = await request(app).get('/health').expect(200);
      expect(healthy.headers['cache-control']).to.equal('no-store');
      expect(healthy.body.releaseId).to.equal(releaseId);
      expect(healthy.body.status).to.equal('ok');
      googlePlayAuthorityReadiness.set('failed');
      const degraded = await request(app).get('/health').expect(503);
      expect(degraded.body.releaseId).to.equal(releaseId);
      expect(degraded.body.status).to.equal('degraded');
      expect(degraded.headers['cache-control']).to.equal('no-store');
    } finally {
      stub.restore();
      googlePlayAuthorityReadiness.set(previous);
    }
  });

  it('creates products and service clients through local admin mode', async () => {
    const product = await request(app)
      .post('/admin/products')
      .set('x-billing-admin', 'dev-admin-token')
      .send({ productCode: 'example_notes', name: 'Example Notes', defaultProvider: 'stripe' })
      .expect(201);

    expect(product.body.productCode).to.equal('example_notes');

    const client = await request(app)
      .post('/admin/service-clients')
      .set('x-billing-admin', 'dev-admin-token')
      .send({
        clientId: 'example_notes_backend',
        productCode: 'example_notes',
        allowedScopes: ['billing.plans.read', 'billing.entitlements.read']
      })
      .expect(201);

    expect(client.body.client.clientId).to.equal('example_notes_backend');
    expect(client.body.clientSecret).to.match(/^bill_/);
  });

  it('issues local OAuth tokens and derives product from service client', async () => {
    await db('billing_products').insert({ product_code: 'example_notes', name: 'Example Notes' });
    await db('billing_plans').insert({
      product_code: 'example_notes',
      plan_code: 'free',
      display_name: 'Free',
      billing_interval: 'free'
    });

    const clientResponse = await request(app)
      .post('/admin/service-clients')
      .set('x-billing-admin', 'dev-admin-token')
      .send({
        clientId: 'example_notes_backend',
        productCode: 'example_notes',
        allowedScopes: ['billing.plans.read']
      })
      .expect(201);

    const token = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'client_credentials',
        client_id: 'example_notes_backend',
        client_secret: clientResponse.body.clientSecret,
        scope: 'billing.plans.read'
      })
      .expect(200);

    const plans = await request(app)
      .get('/internal/plans')
      .set('authorization', `Bearer ${token.body.access_token}`)
      .expect(200);

    expect(plans.body.productCode).to.equal('example_notes');
    expect(plans.body.plans).to.have.length(1);
    expect(plans.body.plans[0].planCode).to.equal('free');
  });

  it('returns plan-grant idempotency keys to authorized review-access operators', async () => {
    await db('billing_products').insert({ product_code: 'example_notes', name: 'Example Notes' });
    await db('billing_plans').insert({
      product_code: 'example_notes',
      plan_code: 'personal_monthly',
      display_name: 'Personal',
      billing_interval: 'month'
    });

    const idempotencyKey = 'review:submission-2026:app_store:paid';
    const startsAt = new Date();
    const expiresAt = new Date(startsAt.getTime() + 86_400_000);
    await request(app)
      .post('/admin/products/example_notes/plan-access-grants')
      .set('x-billing-admin', 'dev-admin-token')
      .send({
        externalAccountId: 'review-user',
        accountType: 'user',
        planCode: 'personal_monthly',
        grantType: 'store_review',
        storeContext: 'app_store',
        startsAt: startsAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        reasonCode: 'store_review_preparation',
        safeNote: 'Bounded Store certification access.',
        idempotencyKey
      })
      .expect(201);

    const inspection = await request(app)
      .get('/admin/products/example_notes/review-access/inspect')
      .query({ externalAccountId: 'review-user' })
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);

    expect(inspection.body.planAccessGrants).to.have.length(1);
    expect(inspection.body.planAccessGrants[0].idempotencyKey).to.equal(idempotencyKey);
  });

  it('reactivates a previously deleted billing account when the product account is recreated', async () => {
    const deletedAt = new Date('2026-01-01T00:00:00.000Z');
    await db('billing_accounts').insert({
      product_code: 'example_notes',
      external_account_id: 'user-1',
      external_account_type: 'user',
      email: null,
      display_name: null,
      deleted_at: deletedAt,
      contact_deleted_at: deletedAt
    });

    const dao = new AccountDao(db);
    const account = await dao.upsert({
      productCode: 'example_notes',
      accountId: 'user-1',
      accountType: 'user',
      email: 'user@example.com',
      displayName: 'Recreated User'
    });

    expect(account.deleted_at).to.equal(null);
    expect(account.contact_deleted_at).to.equal(null);
    expect(account.email).to.equal('user@example.com');
    expect(account.display_name).to.equal('Recreated User');
  });

  it('rejects missing service scopes', async () => {
    await db('billing_products').insert({ product_code: 'example_notes', name: 'Example Notes' });
    const clientResponse = await request(app)
      .post('/admin/service-clients')
      .set('x-billing-admin', 'dev-admin-token')
      .send({
        clientId: 'example_notes_backend',
        productCode: 'example_notes',
        allowedScopes: ['billing.plans.read']
      })
      .expect(201);

    const token = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'client_credentials',
        client_id: 'example_notes_backend',
        client_secret: clientResponse.body.clientSecret,
        scope: 'billing.plans.read'
      })
      .expect(200);

    const response = await request(app)
      .get('/internal/entitlements/user-1')
      .set('authorization', `Bearer ${token.body.access_token}`)
      .expect(403);

    expect(response.body.code).to.equal('billing_service_scope_missing');
  });

  it('creates provider mappings with default price variant and currency', async () => {
    await db('billing_products').insert({ product_code: 'example_notes', name: 'Example Notes' });
    await db('billing_plans').insert({
      product_code: 'example_notes',
      plan_code: 'pro_monthly',
      display_name: 'Pro Monthly',
      billing_interval: 'month'
    });

    const mapping = await request(app)
      .post('/admin/provider-mappings')
      .set('x-billing-admin', 'dev-admin-token')
      .send({
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        provider: 'stripe',
        providerPriceId: 'price_default'
      })
      .expect(201);

    expect(mapping.body.priceVariantCode).to.equal('default');
    expect(mapping.body.currency).to.equal('usd');
  });

  it('allows null entitlement values for unlimited plan limits', async () => {
    await db('billing_products').insert({ product_code: 'example_notes', name: 'Example Notes' });
    await db('billing_plans').insert({
      product_code: 'example_notes',
      plan_code: 'pro_monthly',
      display_name: 'Pro Monthly',
      billing_interval: 'month'
    });

    const entitlements = await request(app)
      .put('/admin/products/example_notes/plans/pro_monthly/entitlements')
      .set('x-billing-admin', 'dev-admin-token')
      .send({
        entitlements: {
          workspace_access: true,
          ai_assistant: true,
          max_boards: null
        }
      })
      .expect(200);

    const maxBoards = entitlements.body.items.find((item: { featureKey: string }) => item.featureKey === 'max_boards');
    expect(maxBoards.value.type).to.equal('json');
    expect(maxBoards.value.value).to.equal(null);
  });

  it('allows distinct provider price mappings by variant and currency but rejects exact duplicates', async () => {
    const base = {
      product_code: 'example_notes',
      plan_code: 'pro_monthly',
      provider: 'stripe',
      provider_product_id: 'prod_1',
      lookup_key: null,
      unit_amount: 900,
      active: true,
      metadata_json: stringifyJson({})
    };

    await db('billing_plan_provider_prices').insert({
      ...base,
      price_variant_code: 'default',
      currency: 'usd',
      provider_price_id: 'price_usd'
    });
    await db('billing_plan_provider_prices').insert({
      ...base,
      price_variant_code: 'default',
      currency: 'eur',
      provider_price_id: 'price_eur'
    });
    await db('billing_plan_provider_prices').insert({
      ...base,
      price_variant_code: 'legacy_2026',
      currency: 'usd',
      provider_price_id: 'price_legacy'
    });

    let duplicateFailed = false;
    try {
      await db('billing_plan_provider_prices').insert({
        ...base,
        price_variant_code: 'default',
        currency: 'usd',
        provider_price_id: 'price_duplicate'
      });
    } catch (error) {
      duplicateFailed = true;
      expect(error).to.be.instanceOf(Error);
    }
    expect(duplicateFailed).to.equal(true);
  });

  it('stores webhook events idempotently by provider event id', async () => {
    await db('billing_provider_events').insert({
      provider: 'stripe',
      provider_event_id: 'evt_test',
      event_type: 'customer.subscription.updated',
      payload_json: stringifyJson({ id: 'evt_test' }),
      processing_status: 'processed'
    });

    const count = await db('billing_provider_events').where({ provider_event_id: 'evt_test' }).count<{ count: number }[]>({ count: '*' });
    expect(Number(count[0]?.count)).to.equal(1);
  });

  it('rejects unsigned PayPal webhooks before persistence', async () => {
    await request(app)
      .post('/paypal/webhook')
      .set('content-type', 'application/json')
      .send(JSON.stringify({ id: 'WH-test', event_type: 'PAYMENT.CAPTURE.COMPLETED' }))
      .expect(400);

    const rows = await db('billing_provider_events').where({ provider: 'paypal', provider_event_id: 'WH-test' });
    expect(rows).to.have.length(0);
  });

  it('rejects unsigned PayPal webhooks before provider config is required', async () => {
    const getBoolean = sinon.stub(configService, 'getBoolean').callsFake((key) => {
      if (key === 'paypal.enabled') return false;
      return false;
    });
    const getOptionalString = sinon.stub(configService, 'getOptionalString').callsFake((key) => {
      if (key === 'paypal.webhookId') return undefined;
      return undefined;
    });
    try {
      await request(app)
        .post('/paypal/webhook')
        .set('content-type', 'application/json')
        .send(JSON.stringify({ id: 'WH-disabled', event_type: 'PAYMENT.CAPTURE.COMPLETED' }))
        .expect(400);

      const rows = await db('billing_provider_events').where({ provider: 'paypal', provider_event_id: 'WH-disabled' });
      expect(rows).to.have.length(0);
    } finally {
      getBoolean.restore();
      getOptionalString.restore();
    }
  });

  it('rejects Apple webhooks without a signed payload before persistence', async () => {
    const getBoolean = sinon.stub(configService, 'getBoolean').callsFake((key) => key === 'apple.enabled');
    try {
      await request(app)
        .post('/apple/webhook')
        .set('content-type', 'application/json')
        .send(JSON.stringify({ notificationType: 'TEST' }))
        .expect(400);
    } finally {
      getBoolean.restore();
    }
  });

  it('stores verified PayPal webhooks idempotently', async () => {
    const fetchStub = sinon.stub(globalThis, 'fetch');
    const getBoolean = sinon.stub(configService, 'getBoolean').callsFake((key) => {
      if (key === 'paypal.enabled') return true;
      return false;
    });
    const getString = sinon.stub(configService, 'getString').callsFake((key) => {
      if (key === 'paypal.baseUrl') return 'https://api-m.sandbox.paypal.com';
      return '';
    });
    const getOptionalString = sinon.stub(configService, 'getOptionalString').callsFake((key) => {
      if (key === 'paypal.clientId') return 'client-id';
      if (key === 'paypal.clientSecret') return 'client-secret';
      if (key === 'paypal.webhookId') return 'webhook-id';
      return undefined;
    });
    try {
      fetchStub.onCall(0).resolves(new Response(JSON.stringify({ access_token: 'token', expires_in: 3600 }), { status: 200 }));
      fetchStub.onCall(1).resolves(new Response(JSON.stringify({ verification_status: 'SUCCESS' }), { status: 200 }));
      fetchStub.onCall(2).resolves(new Response(JSON.stringify({ verification_status: 'SUCCESS' }), { status: 200 }));
      const body = { id: 'WH-idempotent', event_type: 'BILLING.TEST.IGNORED', resource: { id: 'resource-1' } };
      const headers = {
        'paypal-transmission-id': 't-1',
        'paypal-transmission-time': '2026-05-12T00:00:00Z',
        'paypal-cert-url': 'https://paypal.test/cert',
        'paypal-auth-algo': 'SHA256withRSA',
        'paypal-transmission-sig': 'sig'
      };

      await request(app)
        .post('/paypal/webhook')
        .set(headers)
        .set('content-type', 'application/json')
        .send(JSON.stringify(body))
        .expect(200);

      await request(app)
        .post('/paypal/webhook')
        .set(headers)
        .set('content-type', 'application/json')
        .send(JSON.stringify(body))
        .expect(200);

      const rows = await db('billing_provider_events').where({ provider: 'paypal', provider_event_id: 'WH-idempotent' });
      expect(rows).to.have.length(1);
      expect(rows[0].processing_status).to.equal('processed');
    } finally {
      fetchStub.restore();
      getBoolean.restore();
      getString.restore();
      getOptionalString.restore();
    }
  });

  it('finalizes approved PayPal subscriptions through the internal return-flow API', async () => {
    await db('billing_products').insert({ product_code: 'example_notes', name: 'Example Notes', default_provider: 'paypal' });
    await db('billing_plans').insert({
      product_code: 'example_notes',
      plan_code: 'pro_monthly',
      display_name: 'Pro Monthly',
      billing_interval: 'month'
    });
    await db('billing_accounts').insert({
      id: 30,
      product_code: 'example_notes',
      external_account_id: 'paypal-return-user',
      external_account_type: 'user',
      email: 'paypal-return-user@example.com'
    });
    await db('billing_checkout_sessions').insert({
      id: 31,
      billing_account_id: 30,
      product_code: 'example_notes',
      plan_code: 'pro_monthly',
      provider: 'paypal',
      checkout_request_id: 'return-flow-subscription',
      provider_idempotency_key: 'billing:checkout:test:return-flow-subscription:hash',
      price_variant_code: 'default',
      currency: 'usd',
      checkout_mode: 'subscription',
      request_hash: 'hash',
      provider_session_id: 'SUB-RETURN',
      status: 'created',
      request_json: stringifyJson({})
    });
    const clientResponse = await request(app)
      .post('/admin/service-clients')
      .set('x-billing-admin', 'dev-admin-token')
      .send({
        clientId: 'paypal_return_backend',
        productCode: 'example_notes',
        allowedScopes: ['billing.checkout.create']
      })
      .expect(201);
    const token = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'client_credentials',
        client_id: 'paypal_return_backend',
        client_secret: clientResponse.body.clientSecret,
        scope: 'billing.checkout.create'
      })
      .expect(200);

    const fetchStub = sinon.stub(globalThis, 'fetch').callsFake(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith('/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'token', expires_in: 3600 }), { status: 200 });
      }
      if (href.endsWith('/v1/billing/subscriptions/SUB-RETURN')) {
        return new Response(JSON.stringify({ id: 'SUB-RETURN', status: 'ACTIVE' }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'unexpected url', href }), { status: 500 });
    });
    const getBoolean = sinon.stub(configService, 'getBoolean').callsFake((key) => key === 'paypal.enabled');
    const getString = sinon.stub(configService, 'getString').callsFake((key) => {
      if (key === 'paypal.baseUrl') return 'https://api-m.sandbox.paypal.com';
      return '';
    });
    const getOptionalString = sinon.stub(configService, 'getOptionalString').callsFake((key) => {
      if (key === 'paypal.clientId') return 'client-id';
      if (key === 'paypal.clientSecret') return 'client-secret';
      return undefined;
    });
    try {
      const finalized = await request(app)
        .post('/internal/checkout-session/finalize')
        .set('authorization', `Bearer ${token.body.access_token}`)
        .send({ provider: 'paypal', providerSessionId: 'SUB-RETURN' })
        .expect(200);

      expect(finalized.body).to.include({
        provider: 'paypal',
        providerSessionId: 'SUB-RETURN',
        checkoutMode: 'subscription',
        fulfilled: true,
        subscriptionId: 'SUB-RETURN'
      });
      const subscription = await db('billing_subscriptions').where({ provider: 'paypal', provider_subscription_id: 'SUB-RETURN' }).first();
      expect(subscription).to.include({
        billing_account_id: 30,
        product_code: 'example_notes',
        plan_code: 'pro_monthly',
        status: 'active'
      });
      const checkout = await db('billing_checkout_sessions').where({ id: 31 }).first();
      expect(checkout.status).to.equal('completed');
    } finally {
      fetchStub.restore();
      getBoolean.restore();
      getString.restore();
      getOptionalString.restore();
    }
  });

  it('lists jobs through the admin API with status and type filters', async () => {
    await db('billing_jobs').insert([
      {
        job_id: 'job-queued',
        queue_name: 'billing',
        job_type: 'reconciliation.run',
        payload_json: stringifyJson({ provider: 'stripe' }),
        status: 'queued',
        attempts: 0,
        max_attempts: 5,
        run_after: new Date(),
        created_at: new Date(),
        updated_at: new Date()
      },
      {
        job_id: 'job-failed',
        queue_name: 'billing',
        job_type: 'checkout-maintenance.mark-expired',
        payload_json: stringifyJson({}),
        status: 'failed',
        attempts: 5,
        max_attempts: 5,
        run_after: new Date(),
        last_error: 'boom',
        created_at: new Date(),
        updated_at: new Date()
      }
    ]);

    const all = await request(app)
      .get('/admin/jobs')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);

    const failed = await request(app)
      .get('/admin/jobs?status=failed&jobType=checkout-maintenance.mark-expired')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);

    expect(all.body.items).to.have.length(2);
    expect(failed.body.items).to.have.length(1);
    expect(failed.body.items[0].jobId).to.equal('job-failed');
  });

  it('lists completed one-time purchases through the admin API', async () => {
    await db('billing_products').insert({ product_code: 'example_notes', name: 'Example Notes' });
    await db('billing_plans').insert({
      product_code: 'example_notes',
      plan_code: 'premium_themes_pack',
      display_name: 'Premium Themes Pack',
      billing_interval: 'one_time'
    });
    await db('billing_accounts').insert({
      id: 10,
      product_code: 'example_notes',
      external_account_id: 'user-1',
      external_account_type: 'user',
      email: 'user-1@example.com',
      display_name: 'User One'
    });
    await db('billing_purchases').insert({
      billing_account_id: 10,
      product_code: 'example_notes',
      plan_code: 'premium_themes_pack',
      provider: 'stripe',
      provider_checkout_session_id: 'cs_test_1',
      provider_payment_intent_id: 'pi_test_1',
      status: 'completed',
      checkout_mode: 'payment',
      price_variant_code: 'promo_2026',
      amount: 500,
      currency: 'usd',
      metadata_json: stringifyJson({ stripe_product: 'Example Notes Premium Themes Pack' })
    });

    const purchases = await request(app)
      .get('/admin/purchases')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);

    expect(purchases.body.items).to.have.length(1);
    expect(purchases.body.items[0]).to.include({
      productCode: 'example_notes',
      planCode: 'premium_themes_pack',
      planDisplayName: 'Premium Themes Pack',
      billingInterval: 'one_time',
      billingType: 'One-time payment',
      status: 'completed',
      priceVariantCode: 'promo_2026',
      checkoutMode: 'payment',
      providerPaymentIntentId: 'pi_test_1',
      externalAccountId: 'user-1',
      externalAccountType: 'user',
      accountEmail: 'user-1@example.com',
      accountDisplayName: 'User One',
      amount: 500
    });

    const filtered = await request(app)
      .get('/admin/purchases?externalAccountId=user-1&planCode=premium_themes_pack&status=completed')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);

    expect(filtered.body.items).to.have.length(1);

    const empty = await request(app)
      .get('/admin/purchases?externalAccountId=missing-user')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);

    expect(empty.body.items).to.have.length(0);
  });

  it('lists subscriptions with admin display fields', async () => {
    await db('billing_products').insert({ product_code: 'example_notes', name: 'Example Notes' });
    await db('billing_plans').insert({
      product_code: 'example_notes',
      plan_code: 'pro_monthly',
      display_name: 'Pro Monthly',
      billing_interval: 'month'
    });
    await db('billing_accounts').insert({
      id: 11,
      product_code: 'example_notes',
      external_account_id: 'user-2',
      external_account_type: 'user',
      email: 'user-2@example.com',
      display_name: 'User Two'
    });
    await db('billing_subscriptions').insert({
      billing_account_id: 11,
      product_code: 'example_notes',
      plan_code: 'pro_monthly',
      provider: 'stripe',
      provider_subscription_id: 'sub_test_1',
      status: 'active',
      raw_provider_status: 'active',
      metadata_json: stringifyJson({})
    });

    const subscriptions = await request(app)
      .get('/admin/subscriptions')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);

    expect(subscriptions.body.items).to.have.length(1);
    expect(subscriptions.body.items[0]).to.include({
      productCode: 'example_notes',
      planCode: 'pro_monthly',
      planDisplayName: 'Pro Monthly',
      billingInterval: 'month',
      billingType: 'Subscription',
      providerSubscriptionId: 'sub_test_1',
      externalAccountId: 'user-2',
      externalAccountType: 'user',
      accountEmail: 'user-2@example.com',
      accountDisplayName: 'User Two',
      status: 'active'
    });

    const filtered = await request(app)
      .get('/admin/subscriptions?search=user-2@example.com&planCode=pro_monthly&status=active')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);

    expect(filtered.body.items).to.have.length(1);
  });

  it('filters accounts by product and account search text', async () => {
    await db('billing_accounts').insert([
      {
        product_code: 'example_notes',
        external_account_id: 'notesx-super-sub-user',
        external_account_type: 'user',
        email: 'notesx-super-sub-user@example.com',
        display_name: 'Notes Super'
      },
      {
        product_code: 'gaia_cloud',
        external_account_id: 'gaia-user',
        external_account_type: 'user',
        email: 'gaia-user@example.com',
        display_name: 'GAIA User'
      }
    ]);

    const accounts = await request(app)
      .get('/admin/accounts?productCode=example_notes&search=super')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);

    expect(accounts.body.items).to.have.length(1);
    expect(accounts.body.items[0]).to.include({
      productCode: 'example_notes',
      externalAccountId: 'notesx-super-sub-user'
    });
  });

  it('lists account timeline events through admin APIs', async () => {
    await db('billing_accounts').insert({
      id: 50,
      product_code: 'example_notes',
      external_account_id: 'timeline-user',
      external_account_type: 'user',
      email: 'timeline-user@example.com'
    });
    await db('billing_account_timeline_events').insert({
      product_code: 'example_notes',
      billing_account_id: 50,
      external_account_id: 'timeline-user',
      category: 'checkout',
      event_type: 'checkout.created',
      summary: 'Checkout created for timeline user',
      metadata_json: stringifyJson({ providerSessionId: 'cs_test_timeline' })
    });

    const byAccount = await request(app)
      .get('/admin/accounts/50/timeline')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);

    expect(byAccount.body.items).to.have.length(1);
    expect(byAccount.body.items[0]).to.include({
      productCode: 'example_notes',
      externalAccountId: 'timeline-user',
      category: 'checkout'
    });

    const byExternalId = await request(app)
      .get('/admin/timeline?productCode=example_notes&externalAccountId=timeline-user')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);

    expect(byExternalId.body.items).to.have.length(1);

    await db('billing_activity_events').insert({
      dedupe_key: 'stripe:checkout:checkout.created:cs_test_timeline',
      product_code: 'example_notes',
      billing_account_id: 50,
      external_account_id: 'timeline-user',
      plan_code: 'pro_monthly',
      provider: 'stripe',
      activity_type: 'checkout',
      event_type: 'checkout.created',
      title: 'Checkout created',
      status: 'processed',
      provider_resource_id: 'cs_test_timeline',
      metadata_json: stringifyJson({ providerSessionId: 'cs_test_timeline' })
    });

    const activity = await request(app)
      .get('/admin/billing-activity?provider=stripe&activityType=checkout&search=timeline')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);

    expect(activity.body.items).to.have.length(1);
    expect(activity.body.items[0]).to.include({
      productCode: 'example_notes',
      externalAccountId: 'timeline-user',
      activityType: 'checkout'
    });

    const accountActivity = await request(app)
      .get('/admin/accounts/50/billing-activity')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);

    expect(accountActivity.body.items).to.have.length(1);

    const backfill = await request(app)
      .post('/admin/billing-activity/backfill')
      .set('x-billing-admin', 'dev-admin-token')
      .send({})
      .expect(200);

    expect(backfill.body.recorded).to.be.greaterThan(0);
    expect(backfill.body.sources.timeline_events).to.be.greaterThan(0);
  });

  it('reports known activity accounts for every provider through authenticated read-only admin routes', async () => {
    await db('billing_accounts').insert({ id: 88, product_code: 'example_notes',
      external_account_id: 'reporting-user', external_account_type: 'user' });
    for (const provider of ['apple', 'google_play', 'stripe', 'paypal']) {
      await db('billing_activity_events').insert({ dedupe_key: `account-reporting:${provider}`,
        product_code: 'example_notes', billing_account_id: 88, provider,
        activity_type: 'subscription', event_type: 'subscription.active', title: 'Active subscription' });
    }
    await db('billing_activity_events').insert({ dedupe_key: 'accountless-provider-event', provider: 'apple',
      activity_type: 'webhook', event_type: 'SUBSCRIBED', title: 'Provider event',
      metadata_json: stringifyJson({ accountId: 'reporting-user' }) });
    await request(app).get('/admin/billing-activity').expect(401);
    await request(app).get('/admin/accounts/88/billing-activity').expect(401);

    const path = '/admin/billing-activity?productCode=example_notes&externalAccountId=reporting-user';
    const linked = await request(app).get(path).set('x-billing-admin', 'dev-admin-token').expect(200);
    expect(linked.body.items).to.have.length(4);
    for (const provider of ['apple', 'google_play', 'stripe', 'paypal']) {
      const filtered = await request(app).get(path + `&provider=${provider}`)
        .set('x-billing-admin', 'dev-admin-token').expect(200);
      expect(filtered.body.items).to.have.length(1);
      expect(filtered.body.items[0]).to.include({ billingAccountId: 88, externalAccountId: 'reporting-user', provider });
    }
    const scoped = await request(app).get('/admin/accounts/88/billing-activity?search=reporting-user')
      .set('x-billing-admin', 'dev-admin-token').expect(200);
    expect(scoped.body.items).to.have.length(4);
    const events = await request(app).get('/admin/billing-activity?activityType=webhook')
      .set('x-billing-admin', 'dev-admin-token').expect(200);
    expect(events.body.items).to.have.length(1);
    expect(events.body.items[0]).to.include({ billingAccountId: null, externalAccountId: null });
    expect(await db('billing_activity_events').whereNotNull('external_account_id')).to.have.length(0);
    expect(await db('billing_subscriptions')).to.have.length(0);
    expect(await db('billing_credit_grants')).to.have.length(0);
  });

  it('persists reconciliation event scope without hiding missing required or unknown events', async () => {
    const eventTypes = [
      'charge.succeeded', 'charge.updated', 'payment_intent.created', 'payment_intent.succeeded',
      'checkout.session.completed', 'refund.created', 'future.event'
    ];
    const events = eventTypes.map((type, index) => ({
      id: `evt_scope_${index}`, type, created: 100,
      data: { object: { metadata: { product_code: 'reconciliation_fixture' } } }
    }));
    const adapter = new StripeProviderAdapter({
      events: { list: sinon.stub().resolves({ data: events }) },
      subscriptions: { list: sinon.stub().resolves({ data: [] }) },
      checkout: { sessions: { list: sinon.stub().resolves({ data: [
        { id: 'cs_scope_missing', status: 'complete', metadata: { product_code: 'reconciliation_fixture' } }
      ] }) } },
      refunds: { list: sinon.stub().resolves({ data: [] }) },
      disputes: { list: sinon.stub().resolves({ data: [] }) }
    } as unknown as Stripe);
    await db('billing_provider_events').insert({
      provider: 'stripe', provider_event_id: 'evt_scope_4', event_type: 'checkout.session.completed',
      payload_json: stringifyJson(events[4]), processing_status: 'failed', error_message: 'retained failure'
    });
    const retained = await db('billing_provider_events').select('*');
    const getProvider = sinon.stub(BillingProviderRegistryImpl.prototype, 'getProvider').returns(adapter);

    try {
      await request(app).post('/admin/reconciliation-runs').send({ provider: 'stripe' }).expect(401);

      const run = await request(app).post('/admin/reconciliation-runs')
        .set('x-billing-admin', 'dev-admin-token').send({ provider: 'stripe' }).expect(202);

      expect(run.body).to.include({ status: 'completed', repair: false, checkedCount: 8, driftCount: 3, repairedCount: 0 });
      expect(run.body.metadata).to.deep.equal({ notIngestedProviderEvents: {
        count: 4, byEventType: {
          'charge.succeeded': 1, 'charge.updated': 1, 'payment_intent.created': 1, 'payment_intent.succeeded': 1
        }
      } });

      const listed = await request(app).get('/admin/reconciliation-runs')
        .set('x-billing-admin', 'dev-admin-token').expect(200);
      const items = await request(app).get(`/admin/reconciliation-runs/${run.body.id}`)
        .set('x-billing-admin', 'dev-admin-token').expect(200);

      expect(listed.body.items[0]).to.deep.equal(run.body);
      expect(items.body.items.map((item: { providerResourceId: string }) => item.providerResourceId)).to.have.members([
        'evt_scope_5', 'evt_scope_6', 'cs_scope_missing'
      ]);
      expect(items.body.items.every((item: { actionTaken: string }) => item.actionTaken === 'detected')).to.equal(true);
      expect(await db('billing_provider_events').select('*')).to.deep.equal(retained);
      expect(await db('billing_provider_event_attempts')).to.have.length(0);
      expect(await db('billing_purchases')).to.have.length(0);
      expect(await db('billing_entitlement_grants')).to.have.length(0);
    } finally {
      getProvider.restore();
    }
  });

  it('exposes webhook processing attempts and reconciliation drift rows', async () => {
    await db('billing_provider_events').insert({
      id: 70,
      provider: 'stripe',
      provider_event_id: 'evt_attempts',
      event_type: 'charge.refunded',
      payload_json: stringifyJson({ id: 'evt_attempts', type: 'charge.refunded' }),
      processing_status: 'failed',
      attempt_count: 1,
      error_message: 'boom'
    });
    await db('billing_provider_event_attempts').insert({
      provider_event_id: 70,
      triggered_by: 'test',
      status: 'failed',
      error_message: 'boom',
      metadata_json: stringifyJson({})
    });
    await db('billing_reconciliation_runs').insert({
      id: 80,
      provider: 'stripe',
      status: 'completed',
      checked_count: 1,
      drift_count: 1,
      repaired_count: 0
    });
    await db('billing_reconciliation_items').insert({
      run_id: 80,
      provider: 'stripe',
      resource_type: 'provider_event',
      provider_resource_id: 'evt_missing',
      drift_type: 'missing_local_record',
      action_taken: 'detected',
      before_json: stringifyJson(null),
      after_json: stringifyJson({ id: 'evt_missing' })
    });

    const attempts = await request(app)
      .get('/admin/webhook-events/70/attempts')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);
    expect(attempts.body.items[0]).to.include({ triggeredBy: 'test', status: 'failed' });

    const runs = await request(app)
      .get('/admin/reconciliation-runs')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);
    expect(runs.body.items[0]).to.include({ provider: 'stripe', driftCount: 1 });

    const items = await request(app)
      .get('/admin/reconciliation-runs/80')
      .set('x-billing-admin', 'dev-admin-token')
      .expect(200);
    expect(items.body.items[0]).to.include({ providerResourceId: 'evt_missing', driftType: 'missing_local_record' });
  });

  it('tracks purchase refund lifecycle idempotently without counting pending refunds as completed refunds', async () => {
    await db('billing_products').insert({ product_code: 'example_notes', name: 'Example Notes' });
    await db('billing_plans').insert({
      product_code: 'example_notes',
      plan_code: 'premium_themes_pack',
      display_name: 'Premium Themes Pack',
      billing_interval: 'one_time'
    });
    await db('billing_accounts').insert({
      id: 91,
      product_code: 'example_notes',
      external_account_id: 'refund-user',
      external_account_type: 'user'
    });
    await db('billing_purchases').insert({
      id: 92,
      billing_account_id: 91,
      product_code: 'example_notes',
      plan_code: 'premium_themes_pack',
      provider: 'stripe',
      provider_checkout_session_id: 'cs_refund_test',
      provider_payment_intent_id: 'pi_refund_test',
      provider_charge_id: 'ch_refund_test',
      status: 'completed',
      checkout_mode: 'payment',
      price_variant_code: 'default',
      amount: 500,
      currency: 'usd',
      metadata_json: stringifyJson({})
    });

    const dao = new PurchaseDao(db);
    const pending = await dao.applyLifecycleEvent({
      provider: 'stripe',
      providerObjectId: 're_pending',
      providerPaymentIntentId: 'pi_refund_test',
      lifecycleType: 'refund',
      eventType: 'refund.created',
      status: 'pending',
      amount: 500,
      currency: 'usd'
    });

    expect(pending).to.include({ status: 'completed', refunded_amount: 0 });

    const succeeded = await dao.applyLifecycleEvent({
      provider: 'stripe',
      providerObjectId: 're_pending',
      providerPaymentIntentId: 'pi_refund_test',
      lifecycleType: 'refund',
      eventType: 'refund.updated',
      status: 'succeeded',
      amount: 500,
      currency: 'usd'
    });

    expect(succeeded).to.include({ status: 'refunded', refunded_amount: 500 });

    await db('billing_purchases').where({ id: 92 }).update({
      status: 'completed',
      refunded_amount: 0,
      refund_status: null
    });
    await db('billing_purchase_events').where({ purchase_id: 92 }).delete();

    const completed = await dao.applyLifecycleEvent({
      provider: 'stripe',
      providerObjectId: 're_completed',
      providerPaymentIntentId: 'pi_refund_test',
      lifecycleType: 'refund',
      eventType: 'paypal.refund.completed',
      status: 'COMPLETED',
      amount: 500,
      currency: 'usd'
    });

    expect(completed).to.include({ status: 'refunded', refunded_amount: 500, refund_status: 'completed' });

    await dao.applyLifecycleEvent({
      provider: 'stripe',
      providerObjectId: 're_completed',
      providerPaymentIntentId: 'pi_refund_test',
      lifecycleType: 'refund',
      eventType: 'refund.updated',
      status: 'succeeded',
      amount: 500,
      currency: 'usd'
    });

    const events = await db('billing_purchase_events').where({ purchase_id: 92, lifecycle_type: 'refund' });
    const purchase = await db('billing_purchases').where({ id: 92 }).first();
    expect(events).to.have.length(1);
    expect(purchase).to.include({ status: 'refunded', refunded_amount: 500 });
  });

  it('lists refunds, disputes, payment attempts, and checkout sessions through admin APIs', async () => {
    await db('billing_accounts').insert({
      id: 120,
      product_code: 'example_notes',
      external_account_id: 'ops-user',
      external_account_type: 'user',
      email: 'ops-user@example.com'
    });
    await db('billing_purchases').insert({
      id: 121,
      billing_account_id: 120,
      product_code: 'example_notes',
      plan_code: 'premium_themes_pack',
      provider: 'stripe',
      provider_checkout_session_id: 'cs_ops',
      provider_payment_intent_id: 'pi_ops',
      status: 'refunded',
      checkout_mode: 'payment',
      amount: 500,
      refunded_amount: 500,
      currency: 'usd',
      metadata_json: stringifyJson({})
    });
    await db('billing_purchase_events').insert([
      {
        purchase_id: 121,
        provider: 'stripe',
        provider_object_id: 're_ops',
        lifecycle_type: 'refund',
        event_type: 'refund.updated',
        status: 'succeeded',
        amount: 500,
        currency: 'usd',
        metadata_json: stringifyJson({})
      },
      {
        purchase_id: 121,
        provider: 'stripe',
        provider_object_id: 'dp_ops',
        lifecycle_type: 'dispute',
        event_type: 'charge.dispute.created',
        status: 'needs_response',
        amount: 500,
        currency: 'usd',
        metadata_json: stringifyJson({})
      }
    ]);
    await db('billing_payment_attempts').insert({
      billing_account_id: 120,
      product_code: 'example_notes',
      plan_code: 'pro_monthly',
      provider: 'stripe',
      provider_invoice_id: 'in_ops',
      provider_subscription_id: 'sub_ops',
      status: 'failed',
      amount_due: 900,
      currency: 'usd',
      failure_reason: 'card declined',
      metadata_json: stringifyJson({})
    });
    await db('billing_checkout_sessions').insert({
      billing_account_id: 120,
      product_code: 'example_notes',
      plan_code: 'pro_monthly',
      provider: 'stripe',
      checkout_request_id: 'test-checkout-request-ops',
      provider_idempotency_key: 'billing:checkout:test:test-checkout-request-ops:hash',
      price_variant_code: 'default',
      currency: 'usd',
      checkout_mode: 'subscription',
      request_hash: 'hash',
      provider_session_id: 'cs_open',
      status: 'created',
      request_json: stringifyJson({})
    });

    const headers = { 'x-billing-admin': 'dev-admin-token' };
    const refunds = await request(app).get('/admin/refunds?externalAccountId=ops-user').set(headers).expect(200);
    const disputes = await request(app).get('/admin/disputes?externalAccountId=ops-user').set(headers).expect(200);
    const attempts = await request(app).get('/admin/payment-attempts?externalAccountId=ops-user').set(headers).expect(200);
    const sessions = await request(app).get('/admin/checkout-sessions?externalAccountId=ops-user').set(headers).expect(200);

    expect(refunds.body.items[0]).to.include({ providerObjectId: 're_ops', status: 'succeeded', externalAccountId: 'ops-user' });
    expect(disputes.body.items[0]).to.include({ providerObjectId: 'dp_ops', status: 'needs_response', externalAccountId: 'ops-user' });
    expect(attempts.body.items[0]).to.include({ providerInvoiceId: 'in_ops', status: 'failed', failureReason: 'card declined' });
    expect(sessions.body.items[0]).to.include({ providerSessionId: 'cs_open', status: 'created', externalAccountId: 'ops-user' });

    const expired = await request(app).post('/admin/checkout-sessions/mark-expired').set(headers).send({}).expect(202);
    expect(expired.body.expiredCount).to.equal(0);
  });

  it('persists admin complimentary and test permissions, previews without creating, and enforces revoke versions', async () => {
    const headers = { 'x-billing-admin': 'dev-admin-token' };
    await request(app).post('/admin/products').set(headers).send({ productCode: 'admin_fixture', name: 'Fixture product' }).expect(201);
    await db('billing_plans').insert({ product_code: 'admin_fixture', plan_code: 'personal', display_name: 'Personal', billing_interval: 'month', enabled: true });
    const base = '/admin/products/admin_fixture';
    await request(app).get(base + '/review-access/account').query({ externalAccountId: 'external-review-user' }).set(headers).expect(404);
    expect(await db('billing_accounts').where({ product_code: 'admin_fixture' })).to.have.length(0);
    const body = { externalAccountId: 'external-review-user', planCode: 'personal', grantType: 'store_review', storeContext: 'app_store', startsAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString(), reasonCode: 'store_review', safeNote: null, idempotencyKey: 'ui-fixture-complimentary' };
    const created = await request(app).post(base + '/plan-access-grants').set(headers).send(body).expect(201);
    const retry = await request(app).post(base + '/plan-access-grants').set(headers).send(body).expect(201);
    expect(retry.body.id).to.equal(created.body.id);
    const preview = await request(app).get(base + '/review-access/account').set(headers).query({ externalAccountId: body.externalAccountId }).expect(200);
    expect(preview.body.billingAccountId).to.equal(created.body.billingAccountId);
    const inspection = await request(app).get(base + '/review-access/inspect').set(headers).query({ externalAccountId: body.externalAccountId }).expect(200);
    expect(inspection.body.effectiveAccess.planCode).to.equal('personal');
    const authBody = { externalAccountId: body.externalAccountId, provider: 'google_play', providerEnvironment: 'test', providerProductId: 'fixture.credit.pack', purchaseKind: 'consumable', validFrom: body.startsAt, expiresAt: body.expiresAt, maxDistinctTransactions: 1, batchId: 'ui-fixture-review', reasonCode: 'store_review', idempotencyKey: 'ui-fixture-test-permission' };
    const authorization = await request(app).post(base + '/test-purchase-authorizations').set(headers).send(authBody).expect(201);
    const authRetry = await request(app).post(base + '/test-purchase-authorizations').set(headers).send(authBody).expect(201);
    expect(authRetry.body.id).to.equal(authorization.body.id);
    expect(authorization.body).to.include({ maxDistinctTransactions: 1, consumedDistinctTransactions: 0, remainingDistinctTransactions: 1 });
    for (const [resource, record] of [['plan-access-grants', created.body], ['test-purchase-authorizations', authorization.body]] as const) {
      const path = base + '/' + resource;
      await request(app).get(path).set(headers).query({ billingAccountId: preview.body.billingAccountId }).expect(200).then(response => expect(response.body.items).to.have.length(1));
      await request(app).post(path + '/' + record.id + '/revoke').set(headers).send({ expectedVersion: record.version + 1, reasonCode: 'review_complete' }).expect(409);
      await request(app).post(path + '/' + record.id + '/revoke').set(headers).send({ expectedVersion: record.version, reasonCode: 'review_complete' }).expect(200).then(response => expect(response.body.status).to.equal('revoked'));
    }
    await request(app).get(base + '/plan-access-grants').expect(401);
  });

  it('requires a single product for usage administration and isolates matching external account IDs', async () => {
    const headers = { 'x-billing-admin': 'dev-admin-token' };
    const grantUrl = '/admin/accounts/shared/usage/grants';
    const summaryUrl = '/admin/accounts/shared/usage-summary';
    const body = { meterCode: 'token_meter', grantType: 'admin_grant', amount: 41, sourceId: 'seed-grant' };
    for (const product of ['journal', 'planner']) {
      await db('billing_products').insert({ product_code: product, name: product });
      await db('billing_accounts').insert({ product_code: product, external_account_id: 'shared', external_account_type: 'user' });
    }
    await request(app).post('/admin/usage/meters').set(headers)
      .send({ meterCode: body.meterCode, displayName: 'Tokens', enabled: true }).expect(201);
    await request(app).post(grantUrl).send(body).expect(401);
    for (const query of ['', '?productCode=', '?productCode=%20journal', '?productCode=journal&productCode=planner',
      '?productCode=journal,planner', '?productCode[]=planner', '?productCode=journal&productCode[]=planner',
      '?productCode=journal&productCode=journal', '?productCode=journal&productCode[alias]=planner',
      '?productCode=journal&productCode%5B0%5D=planner', '?productCode=journal%20', '?productCode=journal%00planner']) {
      await request(app).post(grantUrl + query).set(headers).send(body).expect(400);
      await request(app).get(summaryUrl + query).set(headers).expect(400);
      // Managed operators also have read-only audit lists across products.
      for (const url of ['/admin/usage/grants', '/admin/usage/events']) {
        await request(app).get(url + query).set(headers).expect(managed && !query ? 200 : 400);
      }
    }
    await request(app).post(grantUrl).set(headers).send({ ...body, productCode: 'journal' }).expect(400);
    await request(app).post(grantUrl + '?productCode=journal').set(headers)
      .send({ ...body, productCode: 'planner' }).expect(400);
    await request(app).get(summaryUrl + '?productCode=journal').expect(401);
    expect(await db('billing_credit_grants').select('id')).to.deep.equal([]);
    await request(app).post(grantUrl + '?productCode=journal').set(headers).send(body).expect(201);
    if (managed) {
      const all = await request(app).get('/admin/usage/grants').set(headers).expect(200);
      expect(all.body.items).to.have.length(1);
    }
    for (const productCode of ['journal', 'planner']) {
      const selected = productCode === 'journal';
      const summary = await request(app).get(summaryUrl).set(headers).query({ productCode, meterCode: body.meterCode }).expect(200);
      expect(summary.body.granted).to.equal(selected ? 41 : 0);
      const grants = await request(app).get('/admin/usage/grants').set(headers).query({ productCode }).expect(200);
      expect(grants.body.items).to.have.length(selected ? 1 : 0);
    }
  });

  it('persists admin credit grants by external account ID and returns accurate fixture usage summaries', async () => {
    const headers = { 'x-billing-admin': 'dev-admin-token' };
    await request(app).post('/admin/products').set(headers).send({ productCode: 'admin_fixture', name: 'Fixture product' }).expect(201);
    await request(app).post('/admin/usage/meters').set(headers).send({ meterCode: 'fixture_credits', displayName: 'Fixture credits', unitName: 'credits', enabled: true }).expect(201);
    await db('billing_accounts').insert({ product_code: 'admin_fixture', external_account_id: 'external-007', external_account_type: 'user' });
    const body = { meterCode: 'fixture_credits', grantType: 'admin_grant', amount: 250, sourceType: 'admin_ui', sourceId: 'fixture-credit-source', metadata: { reason: 'Support credit' } };
    const path = '/admin/accounts/external-007/usage/grants?productCode=admin_fixture';
    const grant = await request(app).post(path).set(headers).send(body).expect(201);
    const retry = await request(app).post(path).set(headers).send(body).expect(201);
    expect(retry.body.id).to.equal(grant.body.id);
    await request(app).post(path).set(headers).send({ ...body, amount: 0 }).expect(400);
    await request(app).post('/admin/accounts/missing-user/usage/grants?productCode=admin_fixture').set(headers).send(body).expect(404);
    const summary = await request(app).get('/admin/accounts/external-007/usage-summary').set(headers).query({ productCode: 'admin_fixture', meterCode: 'fixture_credits' }).expect(200);
    expect(summary.body).to.include({ accountId: 'external-007', granted: 250, used: 0, reserved: 0, remaining: 250 });
    expect(summary.body.breakdown.adminGrant.remainingAmount).to.equal(250);
    await request(app).post('/admin/usage/meters').set(headers).send({ meterCode: 'fixture_credits', displayName: 'Updated meter', unitName: 'credits', enabled: false }).expect(201);
    const meters = await request(app).get('/admin/usage/meters').set(headers).expect(200);
    expect(meters.body.items.find((item: { meterCode: string }) => item.meterCode === 'fixture_credits')).to.include({ displayName: 'Updated meter', unitName: 'credits', enabled: false });
  });

  it('persists supported admin product, mapping, client and identity edits without losing metadata or custom scopes', async () => {
    const headers = { 'x-billing-admin': 'dev-admin-token' };
    await request(app).post('/admin/products').set(headers).send({ productCode: 'admin_fixture', name: 'Fixture product' }).expect(201);
    await request(app).patch('/admin/products/admin_fixture').set(headers).send({ name: 'Updated product', description: 'Operator description', defaultProvider: 'apple', enabled: false }).expect(200);
    const products = await request(app).get('/admin/products').set(headers).expect(200);
    expect(products.body.items[0]).to.include({ name: 'Updated product', defaultProvider: 'apple', enabled: false });
    await db('billing_plans').insert({ product_code: 'admin_fixture', plan_code: 'personal', display_name: 'Personal', billing_interval: 'month' });
    const metadata = { nested: { untouched: true }, nullable: null };
    const mapping = await request(app).post('/admin/provider-mappings').set(headers).send({ productCode: 'admin_fixture', planCode: 'personal', provider: 'stripe', providerPriceId: 'price_before', metadata }).expect(201);
    await request(app).patch('/admin/provider-mappings/' + mapping.body.id).set(headers).send({ providerPriceId: 'price_after', providerProductId: null, lookupKey: null, active: false, unitAmount: null }).expect(200);
    const mappings = await request(app).get('/admin/provider-mappings').set(headers).expect(200);
    expect(mappings.body.items[0]).to.include({ productCode: 'admin_fixture', planCode: 'personal', provider: 'stripe', providerPriceId: 'price_after', active: false, unitAmount: null });
    expect(mappings.body.items[0].metadata).to.deep.equal(metadata);
    const scopes = ['billing.status.read', 'custom.existing.scope'];
    const client = await request(app).post('/admin/service-clients').set(headers).send({ clientId: 'fixture_backend', productCode: 'admin_fixture', allowedScopes: scopes }).expect(201);
    await request(app).patch('/admin/service-clients/' + client.body.client.id).set(headers).send({ enabled: false }).expect(200);
    const rotated = await request(app).post('/admin/service-clients/' + client.body.client.id + '/rotate-secret').set(headers).send({}).expect(200);
    expect(rotated.body.clientSecret).not.to.equal(client.body.clientSecret);
    const clients = await request(app).get('/admin/service-clients').set(headers).expect(200);
    expect(clients.body.items[0]).to.include({ clientId: 'fixture_backend', enabled: false });
    expect(clients.body.items[0].allowedScopes).to.deep.equal(scopes);
    expect(clients.body.items[0]).not.to.have.property('clientSecret');
    const identity = await request(app).post('/admin/service-identities').set(headers).send({ externalClientId: 'fixture-entra-client', displayName: 'Fixture identity', productCode: 'admin_fixture', allowedScopes: scopes }).expect(201);
    await request(app).patch('/admin/service-identities/' + identity.body.id).set(headers).send({ externalSubject: 'fixture-subject', displayName: 'Updated identity', enabled: false }).expect(200);
    const identities = await request(app).get('/admin/service-identities').set(headers).expect(200);
    expect(identities.body.items[0]).to.include({ externalSubject: 'fixture-subject', displayName: 'Updated identity', enabled: false });
    expect(identities.body.items[0].allowedScopes).to.deep.equal(scopes);
  });

  it('accepts a selected usage export retry with an empty 204 response and persists pending state', async () => {
    const headers = { 'x-billing-admin': 'dev-admin-token' };
    const account = await new AccountDao(db).upsert({ productCode: 'admin_fixture', accountId: 'fixture-export-user', accountType: 'user' });
    await db('billing_usage_events').insert({ usage_event_id: 'fixture-usage-event', product_code: 'admin_fixture', billing_account_id: account.id, external_account_id: 'fixture-export-user', meter_code: 'ai_credits', feature_key: 'ai.chat', quantity: 1 });
    await db('billing_usage_outbox').insert({ usage_event_id: 'fixture-usage-event', sink: 'metronome', status: 'dead_letter', attempts: 4, last_error: 'Fixture delivery failure' });
    const before = await request(app).get('/admin/usage/outbox').set(headers).query({ status: 'dead_letter' }).expect(200);
    const retry = await request(app).post('/admin/usage/outbox/' + before.body.items[0].id + '/retry').set(headers).send({}).expect(204);
    expect(retry.text).to.equal('');
    const after = await request(app).get('/admin/usage/outbox').set(headers).expect(200);
    expect(after.body.items[0]).to.include({ status: 'pending', lastError: null });
    await db('billing_usage_outbox').where({ id: before.body.items[0].id }).update({ status: 'exported', exported_at: db.fn.now() });
    const exported = await db('billing_usage_outbox').where({ id: before.body.items[0].id }).first();
    await request(app).post('/admin/usage/outbox/' + before.body.items[0].id + '/retry').set(headers).send({}).expect(204);
    expect(await db('billing_usage_outbox').where({ id: before.body.items[0].id }).first()).to.deep.equal(exported);
  });
});
