import { expect } from 'chai';
import type { Knex } from 'knex';
import sinon from 'sinon';
import type { BillingProviderAdapter } from '@billing/core';
import { disposableDatabase } from './fixtures/disposable-database.js';
import { RefundService } from '../../src/modules/refunds/application/RefundService.js';
import { SubscriptionActionService } from '../../src/modules/subscription-actions/application/SubscriptionActionService.js';
import { ProviderOperationService } from '../../src/modules/providers/application/ProviderOperationService.js';
import { ProviderOperationDao } from '../../src/modules/providers/infrastructure/persistence/ProviderOperationDao.js';
import { ProviderOperationRepositoryImpl } from '../../src/modules/providers/infrastructure/persistence/ProviderOperationRepositoryImpl.js';
import { ProviderOperationExecutionContextImpl } from '../../src/modules/providers/infrastructure/ProviderOperationExecutionContextImpl.js';
import { AccountDao } from '../../src/modules/accounts/infrastructure/persistence/AccountDao.js';
import { BillingAccountRepositoryImpl } from '../../src/modules/accounts/infrastructure/persistence/BillingAccountRepositoryImpl.js';
import { PurchaseDao } from '../../src/modules/purchases/infrastructure/persistence/PurchaseDao.js';
import { PurchaseRepositoryImpl } from '../../src/modules/purchases/infrastructure/persistence/PurchaseRepositoryImpl.js';
import { SubscriptionDao } from '../../src/modules/subscriptions/infrastructure/persistence/SubscriptionDao.js';
import { SubscriptionRepositoryImpl } from '../../src/modules/subscriptions/infrastructure/persistence/SubscriptionRepositoryImpl.js';
import { ProductEventDao } from '../../src/modules/product-events/infrastructure/persistence/ProductEventDao.js';
import { TimelineDao } from '../../src/modules/timeline/infrastructure/persistence/TimelineDao.js';
import { TimelineRepositoryImpl } from '../../src/modules/timeline/infrastructure/persistence/TimelineRepositoryImpl.js';
import { TimelineService } from '../../src/modules/timeline/application/TimelineService.js';
import { AuditLogDao } from '../../src/modules/audit-logs/infrastructure/persistence/AuditLogDao.js';
import { AuditLogRepositoryImpl } from '../../src/modules/audit-logs/infrastructure/persistence/AuditLogRepositoryImpl.js';
import type { ProviderPriceRepository } from '../../src/modules/provider-mappings/domain/ProviderPriceRepository.js';

const url = process.env.INTEGRITY_DATABASE_URL;
const actor = { subject: 'test-operator', email: null, roles: ['Billing.Admin'] };
const eventOptions = {
  enabled: false,
  subscribers: [],
  delivery: { batchSize: 10, maxAttempts: 5, retryBackoffMs: 5000 }
};
for (const client of ['sqlite', 'pg'] as const) {
  (client === 'pg' && !url ? describe.skip : describe)(`Provider mutation recovery ${client}`, function () {
    this.timeout(30_000);
    let database: Awaited<ReturnType<typeof disposableDatabase>>;
    let accountId: number;
    let purchaseId: number;
    let provider: BillingProviderAdapter;
    let refundCall: sinon.SinonStub;
    let resumeCall: sinon.SinonStub;
    const remoteRefunds = new Set<string>();
    beforeEach(async () => {
      database = await disposableDatabase(client, url);
      const db = database.first;
      await db('billing_products').insert({ product_code: 'test', name: 'Test', default_provider: 'stripe' });
      const account = await new AccountDao(db).upsert({
        productCode: 'test',
        accountId: 'account',
        accountType: 'user'
      });
      accountId = Number(account.id);
      await db('billing_plans').insert({
        product_code: 'test',
        plan_code: 'plan',
        display_name: 'Plan',
        billing_interval: 'one_time',
        purchase_entitlement_policy: 'revoke_on_full_refund'
      });
      const purchase = await new PurchaseDao(db).upsertCompleted({
        billingAccountId: accountId,
        productCode: 'test',
        planCode: 'plan',
        provider: 'stripe',
        providerCheckoutSessionId: 'cs_test',
        providerPaymentIntentId: 'pi_test',
        status: 'completed',
        amount: 500,
        currency: 'usd'
      });
      purchaseId = Number(purchase.id);
      await db('billing_entitlement_grants').insert({
        billing_account_id: accountId,
        product_code: 'test',
        purchase_id: purchaseId,
        feature_key: 'access',
        value_type: 'boolean',
        value_json: 'true',
        source: 'purchase',
        status: 'active'
      });
      remoteRefunds.clear();
      refundCall = sinon.stub().callsFake(async (request: { idempotencyKey: string }) => {
        remoteRefunds.add(request.idempotencyKey);
        return {
          provider: 'stripe',
          providerRefundId: 'refund_' + request.idempotencyKey,
          status: 'succeeded',
          amount: 500,
          currency: 'usd'
        };
      });
      resumeCall = sinon
        .stub()
        .resolves({ provider: 'stripe', providerSubscriptionId: 'sub_test', status: 'active', approvalUrl: null });
      provider = { createRefund: refundCall, resumeSubscription: resumeCall } as unknown as BillingProviderAdapter;
    });
    afterEach(async () => {
      sinon.restore();
      await database?.cleanup();
    });
    function dependencies(db: Knex) {
      return {
        accounts: new BillingAccountRepositoryImpl(new AccountDao(db)),
        operations: new ProviderOperationService(
          new ProviderOperationRepositoryImpl(new ProviderOperationDao(db)),
          new ProviderOperationExecutionContextImpl(),
          { durationMs: 120_000, renewalMs: 30_000 }
        ),
        timeline: new TimelineService(new TimelineRepositoryImpl(new TimelineDao(db))),
        audit: new AuditLogRepositoryImpl(new AuditLogDao(db)),
        providers: { isEnabled: () => true, getProvider: () => provider }
      };
    }
    function refunds(db: Knex) {
      const deps = dependencies(db);
      const purchases = new PurchaseRepositoryImpl(new PurchaseDao(db), db, new ProductEventDao(db), eventOptions);
      return new RefundService(
        { list: async () => [] },
        purchases,
        deps.providers,
        deps.timeline,
        deps.audit,
        deps.accounts,
        deps.operations,
        { stripe: 'test' }
      );
    }
    it('recovers after financial commit but before audit completion without another refund or grant', async () => {
      const failure = sinon.stub(AuditLogDao.prototype, 'insert').rejects(new Error('Injected process interruption'));
      const [result] = await Promise.allSettled([refunds(database.first).refundPurchase({ purchaseId, admin: actor })]);
      expect(result?.status).to.equal('rejected');
      expect(remoteRefunds.size).to.equal(1);
      failure.restore();
      const operation = await database
        .first('billing_provider_operations')
        .where({ operation_kind: 'purchase.refund' })
        .first();
      expect(await database.first('billing_jobs').where({ job_type: 'refund.recover' })).to.have.length(1);
      await database.first('billing_provider_operations').update({ retry_after: new Date(0) });
      await refunds(database.second).recover(String(operation.operation_id));
      const purchase = await database.first('billing_purchases').where({ id: purchaseId }).first();
      expect(purchase.status).to.equal('refunded');
      expect(Number(purchase.refunded_amount)).to.equal(500);
      expect(remoteRefunds.size).to.equal(1);
      expect(await database.first('billing_purchase_events')).to.have.length(1);
      expect(await database.first('billing_account_timeline_events')).to.have.length(1);
      expect(await database.first('billing_admin_audit_logs')).to.have.length(1);
      expect((await database.first('billing_entitlement_grants').first()).status).to.equal('revoked');
    });
    it('concurrent refund requests converge on one logical refund', async () => {
      const results = await Promise.allSettled([
        refunds(database.first).refundPurchase({ purchaseId, admin: actor }),
        refunds(database.second).refundPurchase({ purchaseId, admin: actor })
      ]);
      expect(results.some((result) => result.status === 'fulfilled')).to.equal(true);
      expect(remoteRefunds.size).to.equal(1);
      expect(await database.first('billing_purchase_events')).to.have.length(1);
    });
    it('keeps separate completed subscription intents but reuses the key for interrupted recovery', async () => {
      const [row] = await database
        .first('billing_subscriptions')
        .insert({
          billing_account_id: accountId,
          product_code: 'test',
          plan_code: 'plan',
          provider: 'stripe',
          provider_subscription_id: 'sub_test',
          status: 'active'
        })
        .returning('id');
      const id = Number(row.id);
      function actions(db: Knex) {
        const deps = dependencies(db);
        return new SubscriptionActionService(
          new SubscriptionRepositoryImpl(new SubscriptionDao(db), new ProductEventDao(db), eventOptions),
          {} as ProviderPriceRepository,
          deps.providers,
          deps.timeline,
          deps.audit,
          deps.accounts,
          deps.operations,
          { stripe: 'test' },
          {}
        );
      }
      const failure = sinon.stub(AuditLogDao.prototype, 'insert').rejects(new Error('Injected interruption'));
      await Promise.allSettled([actions(database.first).resume({ subscriptionId: id, admin: actor })]);
      failure.restore();
      const operation = await database
        .first('billing_provider_operations')
        .where({ operation_kind: 'subscription.resume' })
        .first();
      await database.first('billing_provider_operations').update({ retry_after: new Date(0) });
      await actions(database.second).recover(String(operation.operation_id));
      expect(resumeCall.firstCall.args[0].idempotencyKey).to.equal(resumeCall.secondCall.args[0].idempotencyKey);
      await actions(database.first).resume({ subscriptionId: id, admin: actor });
      expect(resumeCall.lastCall.args[0].idempotencyKey).not.to.equal(resumeCall.firstCall.args[0].idempotencyKey);
      expect(await database.first('billing_account_timeline_events')).to.have.length(2);
      expect(await database.first('billing_admin_audit_logs')).to.have.length(2);
    });
  });
}
