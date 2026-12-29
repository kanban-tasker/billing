import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import sinon from 'sinon';
import type { BillingProviderAdapter } from '@billing/core';
import { CheckoutSessionDao } from '../../src/modules/checkout/infrastructure/persistence/CheckoutSessionDao.js';
import { CheckoutSessionRepositoryImpl } from '../../src/modules/checkout/infrastructure/persistence/CheckoutSessionRepositoryImpl.js';
import { CheckoutCreationService } from '../../src/modules/checkout/application/CheckoutCreationService.js';
import { ProviderOperationService } from '../../src/modules/providers/application/ProviderOperationService.js';
import { ProviderOperationDao } from '../../src/modules/providers/infrastructure/persistence/ProviderOperationDao.js';
import { ProviderOperationRepositoryImpl } from '../../src/modules/providers/infrastructure/persistence/ProviderOperationRepositoryImpl.js';
import { ProviderOperationExecutionContextImpl } from '../../src/modules/providers/infrastructure/ProviderOperationExecutionContextImpl.js';
import { InternalBillingDao } from '../../src/modules/internal/infrastructure/persistence/InternalBillingDao.js';
import { InternalBillingRepositoryImpl } from '../../src/modules/internal/infrastructure/persistence/InternalBillingRepositoryImpl.js';
import { AccountDao } from '../../src/modules/accounts/infrastructure/persistence/AccountDao.js';
import { JobDao } from '../../src/modules/jobs/infrastructure/persistence/JobDao.js';
import type { CheckoutSessionCreateInput } from '../../src/modules/checkout/domain/CheckoutSessionRepository.js';

const url = process.env.INTEGRITY_DATABASE_URL;
for (const client of ['sqlite', 'pg'] as const) {
  (client === 'pg' && !url ? describe.skip : describe)(`Checkout recovery ${client}`, function () {
    this.timeout(30_000);
    let a: Knex;
    let b: Knex;
    let admin: Knex | undefined;
    let schema: string;
    let input: CheckoutSessionCreateInput;
    let provider: BillingProviderAdapter;
    let customerCalls: sinon.SinonStub;
    let checkoutCalls: sinon.SinonStub;
    const remoteCustomers = new Map<string, string>();
    const remoteSessions = new Map<string, string>();
    beforeEach(async () => {
      const migrations = {
        directory: fileURLToPath(new URL('../../src/db/migrations', import.meta.url)),
        loadExtensions: ['.ts']
      };
      if (client === 'pg') {
        if (!url || !new URL(url).pathname.startsWith('/billing_integrity'))
          throw new Error('Disposable database required.');
        schema = 'checkout_' + randomUUID().replaceAll('-', '');
        admin = knex({ client: 'pg', connection: url });
        await admin.schema.createSchema(schema);
        a = knex({
          client: 'pg',
          connection: url,
          searchPath: [schema],
          pool: { min: 0, max: 3 },
          migrations: { ...migrations, schemaName: schema }
        });
        b = knex({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 3 } });
      } else {
        a = knex({
          client: 'better-sqlite3',
          connection: { filename: ':memory:' },
          useNullAsDefault: true,
          migrations
        });
        b = a;
      }
      await a.migrate.latest();
      await a('billing_products').insert({ product_code: 'test', name: 'Test', default_provider: 'stripe' });
      const account = await new AccountDao(a).upsert({
        productCode: 'test',
        accountId: 'account',
        accountType: 'user'
      });
      const id = Number(account.id);
      input = {
        checkoutRequestId: randomUUID(),
        billingAccountId: id,
        productCode: 'test',
        planCode: 'plan',
        provider: 'stripe',
        priceVariantCode: 'default',
        currency: 'usd',
        checkoutMode: 'payment',
        callerIdempotencyKey: 'intent',
        requestHash: 'fingerprint',
        providerIdempotencyKey: randomUUID(),
        request: {},
        creation: {
          productCode: 'test',
          billingAccountId: id,
          accountGeneration: 1,
          provider: 'stripe',
          environment: 'test',
          customer: { billingAccountId: id, metadata: { product_code: 'test', account_id: 'account' } },
          checkout: {
            mode: 'payment',
            billingAccountId: id,
            providerPriceId: 'price',
            metadata: {},
            successUrl: 'https://app.test/return',
            cancelUrl: 'https://app.test/return'
          }
        }
      };
      remoteCustomers.clear();
      remoteSessions.clear();
      customerCalls = sinon
        .stub()
        .callsFake(async (request: { idempotencyKey: string; existingCustomerId?: string }) => {
          if (request.existingCustomerId) return request.existingCustomerId;
          if (!remoteCustomers.has(request.idempotencyKey))
            remoteCustomers.set(request.idempotencyKey, 'cus_' + remoteCustomers.size);
          return remoteCustomers.get(request.idempotencyKey);
        });
      checkoutCalls = sinon.stub().callsFake(async (request: { idempotencyKey: string }) => {
        if (!remoteSessions.has(request.idempotencyKey))
          remoteSessions.set(request.idempotencyKey, 'cs_' + remoteSessions.size);
        return {
          provider: 'stripe',
          providerSessionId: remoteSessions.get(request.idempotencyKey),
          checkoutUrl: 'https://checkout.test',
          expiresAt: null
        };
      });
      provider = {
        findOrCreateCustomer: customerCalls,
        createCheckoutSession: checkoutCalls
      } as unknown as BillingProviderAdapter;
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
    function service(db: Knex) {
      return new CheckoutCreationService(
        new CheckoutSessionRepositoryImpl(new CheckoutSessionDao(db)),
        { isEnabled: () => true, getProvider: () => provider },
        new InternalBillingRepositoryImpl(new InternalBillingDao(db)),
        new ProviderOperationService(
          new ProviderOperationRepositoryImpl(new ProviderOperationDao(db)),
          new ProviderOperationExecutionContextImpl(),
          { durationMs: 120_000, renewalMs: 30_000 }
        ),
        { stripe: 'test' },
        { test: ['https://app.test/return'] }
      );
    }
    async function retryNow() {
      await a('billing_provider_operations')
        .where({ status: 'uncertain' })
        .update({ retry_after: new Date(0) });
    }
    it('atomically creates one checkout and one recovery job for concurrent matching intent', async () => {
      const rows = await Promise.all([
        new CheckoutSessionDao(a).create(input),
        new CheckoutSessionDao(b).create({
          ...input,
          checkoutRequestId: randomUUID(),
          providerIdempotencyKey: randomUUID()
        })
      ]);
      expect(rows[0]!.id).to.equal(rows[1]!.id);
      expect(await a('billing_checkout_sessions')).to.have.length(1);
      expect(await a('billing_jobs').where({ job_type: 'checkout.create.recover' })).to.have.length(1);
      const [conflicting] = await Promise.allSettled([
        new CheckoutSessionDao(b).create({ ...input, requestHash: 'other' })
      ]);
      expect(conflicting?.status).to.equal('rejected');
    });
    it('rolls back checkout acceptance if durable recovery cannot be created', async () => {
      sinon.stub(JobDao.prototype, 'enqueue').rejects(new Error('Injected outbox failure'));
      const [result] = await Promise.allSettled([new CheckoutSessionDao(a).create(input)]);
      expect(result?.status).to.equal('rejected');
      expect(await a('billing_checkout_sessions')).to.have.length(0);
    });
    it('recovers provider success before local persistence without creating another session', async () => {
      const row = await new CheckoutSessionDao(a).create(input);
      const original = CheckoutSessionDao.prototype.markCreated;
      const failure = sinon
        .stub(CheckoutSessionDao.prototype, 'markCreated')
        .rejects(new Error('Injected interruption'));
      const [first] = await Promise.allSettled([service(a).recover(Number(row.id))]);
      expect(first?.status).to.equal('rejected');
      expect(remoteCustomers.size).to.equal(1);
      expect(remoteSessions.size).to.equal(1);
      failure.restore();
      expect(CheckoutSessionDao.prototype.markCreated).to.equal(original);
      await retryNow();
      const recovered = await service(b).recover(Number(row.id));
      expect(recovered?.providerSessionId).to.equal('cs_0');
      expect(remoteSessions.size).to.equal(1);
      expect(remoteCustomers.size).to.equal(1);
      expect(checkoutCalls.firstCall.args[0]).to.deep.equal(checkoutCalls.lastCall.args[0]);
      expect((await a('billing_checkout_sessions').where({ id: row.id }).first()).status).to.equal('created');
    });
    it('serializes first customer creation while preserving separate checkout intents', async () => {
      const first = await new CheckoutSessionDao(a).create(input);
      const second = await new CheckoutSessionDao(b).create({
        ...input,
        callerIdempotencyKey: 'intent-2',
        checkoutRequestId: randomUUID(),
        providerIdempotencyKey: randomUUID()
      });
      await Promise.allSettled([service(a).recover(Number(first.id)), service(b).recover(Number(second.id))]);
      await retryNow();
      await service(a).recover(Number(first.id));
      await service(b).recover(Number(second.id));
      expect(remoteCustomers.size).to.equal(1);
      expect(remoteSessions.size).to.equal(2);
    });
    it('excludes legacy sessions and refuses changed provider environments', async () => {
      const legacy = await new CheckoutSessionDao(a).create({ ...input, creation: undefined });
      expect(await service(a).recover(Number(legacy.id))).to.equal(null);
      const other = await new CheckoutSessionDao(a).create({
        ...input,
        callerIdempotencyKey: 'other',
        checkoutRequestId: randomUUID(),
        providerIdempotencyKey: randomUUID(),
        creation: { ...input.creation!, environment: 'live' }
      });
      const [result] = await Promise.allSettled([service(b).recover(Number(other.id))]);
      expect(result?.status).to.equal('rejected');
      expect(checkoutCalls.called).to.equal(false);
    });
  });
}
