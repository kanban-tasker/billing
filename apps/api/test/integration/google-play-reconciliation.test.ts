import { expect } from 'chai';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import sinon from 'sinon';
import type { Knex } from 'knex';
import { createContainer } from '../../src/di/inversify.config.js';
import * as reconciliationMigration from '../../src/db/migrations/20261116000100_google_play_reconciliation.js';
import { TYPES } from '../../src/di/types.js';
import { HttpError } from '../../src/http/errors.js';
import type { GooglePlayPurchaseService } from '../../src/modules/google-play/application/GooglePlayPurchaseService.js';
import type { GooglePlayReconciliationService } from '../../src/modules/google-play/application/GooglePlayReconciliationService.js';
import type { GooglePlayPurchaseTokenRepository } from '../../src/modules/google-play/domain/GooglePlayPurchaseTokenRepository.js';
import { GooglePlayPublisherError, type GooglePlayPurchaseSnapshot } from '../../src/modules/google-play/domain/GooglePlayPublisher.js';
import { GooglePlayPurchaseTokenDao } from '../../src/modules/google-play/infrastructure/persistence/GooglePlayPurchaseTokenDao.js';
import { AesGcmGooglePlayTokenVault } from '../../src/modules/google-play/infrastructure/security/AesGcmGooglePlayTokenVault.js';
import type { BillingMutationService } from '../../src/modules/mutations/application/BillingMutationService.js';
import type { ProviderEventRepository } from '../../src/modules/webhooks/domain/ProviderEventRepository.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

for (const client of ['sqlite', 'pg'] as const) {
  const suite = client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe;
  suite(`Google Play reconciliation on ${client}`, function () {
    this.timeout(30000);

    it('preserves an existing subscription activity across the schema upgrade', async () => {
      const { first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      try {
        await reconciliationMigration.down(db);
        const product = 'legacy_subscription';
        const tokenHash = 'a'.repeat(64);
        const period = 'b'.repeat(64);
        const expiry = new Date('2026-11-16T16:00:00.123Z');
        const owner = { product_code: product, billing_account_id: 1, provider_environment: 'test' };
        const metadata = { purchaseState: 'expired', rawProviderStatus: 'SUBSCRIPTION_STATE_EXPIRED',
          expiryTime: expiry.toISOString(), cancelAtPeriodEnd: false };
        await db('billing_products').insert({ product_code: product, name: 'Legacy', default_provider: 'google_play' });
        await db('billing_accounts').insert({ id: 1, product_code: product, external_account_id: 'reviewer', external_account_type: 'user' });
        const dao = new GooglePlayPurchaseTokenDao(db);
        await dao.createToken({ purchaseTokenHash: tokenHash, packageName: 'com.example', productId: 'personal',
          productType: 'subscription', encrypted: { ciphertext: 'test', iv: 'unused', authTag: 'unused', keyVersion: 1 } });
        await db('billing_google_play_purchase_tokens').update({ ...owner, fulfillment_status: 'completed' });
        await db('billing_subscriptions').insert({ ...owner, provider: 'google_play', plan_code: 'personal',
          provider_subscription_id: tokenHash, status: 'canceled', raw_provider_status: metadata.rawProviderStatus,
          current_period_end: expiry, metadata_json: JSON.stringify({ ...metadata, currentPeriodKey: period }) });
        await db('billing_activity_events').insert({ product_code: product, billing_account_id: 1, provider: 'google_play',
          provider_resource_id: tokenHash, event_type: 'google_play.subscription.verified', activity_type: 'subscription',
          status: 'processed', title: 'Subscription', occurred_at: new Date(1000),
          summary: 'Google Play subscription canceled for personal.',
          dedupe_key: 'google_play:subscription:google_play.subscription.verified:' + tokenHash,
          metadata_json: JSON.stringify(metadata) });
        await reconciliationMigration.up(db);
        const fields = ['personal', 'canceled', metadata.rawProviderStatus, period, expiry.toISOString(), false];
        expect((await dao.findToken(tokenHash))?.reported_state).to.equal(createHash('sha256').update(JSON.stringify(fields)).digest('hex'));
        expect(await db('billing_activity_events')).to.have.length(1);

        await reconciliationMigration.down(db);
        await db('billing_activity_events').update({ metadata_json: 'null' });
        await reconciliationMigration.up(db);
        expect((await dao.findToken(tokenHash))?.reported_state).to.equal(null);
      } finally {
        await cleanup();
      }
    });

    it('stops polling an already-retrying voided subscription only after its expiration reaches the ledger', async () => {
      const { first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      try {
        const { day, token, publisher, worker } = await paidSubscription(db);
        const hash = createHash('sha256').update(token).digest('hex');
        const expired = new Date(Date.now() - 61 * day);
        const verified = new Date(expired.getTime() + day);
        const rawStatus = 'SUBSCRIPTION_STATE_EXPIRED:VOIDED_ORDER';
        const purchase = () => db('billing_google_play_purchase_tokens').where({ purchase_token_hash: hash });
        await purchase().update({
          purchase_state: 'revoked', raw_provider_status: rawStatus, expiry_time: expired, voided_at: expired,
          last_verified_at: verified, fulfillment_status: 'completed', finalization_status: 'not_required',
          reconciliation_status: 'retry_wait', reconciliation_error_code: 'purchase_not_found',
          reconciliation_attempts: 16, next_reconciliation_at: new Date(1)
        });
        publisher.getPurchase.resetHistory();
        publisher.getPurchase.rejects(new GooglePlayPublisherError('Purchase no longer queryable', 'purchase_not_found', false, undefined, 410));

        // The ledger is still active, so the worker must contact Play even after a prior lookup failed.
        const failed = await worker.reconcileDue().catch(error => error);
        expect(failed.message).to.include('failed for 1 of 1');
        expect(publisher.getPurchase.callCount).to.equal(1);

        const subscription = () => db('billing_subscriptions').where({ provider_subscription_id: hash });
        const { metadata_json: originalMetadata } = await subscription().first();
        await subscription().update({
          status: 'canceled', raw_provider_status: rawStatus, current_period_end: expired, updated_at: verified,
          metadata_json: JSON.stringify({ currentPeriodKey: 'different-renewal-order' })
        });
        await purchase().update({ next_reconciliation_at: new Date(1) });
        const mismatched = await worker.reconcileDue().catch(error => error);
        expect(mismatched.message).to.include('failed for 1 of 1');
        expect(publisher.getPurchase.callCount).to.equal(2);

        await subscription().update({ metadata_json: originalMetadata });
        await purchase().update({ next_reconciliation_at: new Date(1) });
        const before = await purchase().first();
        expect(await worker.reconcileDue()).to.deep.equal({ checked: 0, failed: 0 });
        expect(publisher.getPurchase.callCount).to.equal(2);
        expect(await purchase().first()).to.deep.equal(before);
      } finally {
        await cleanup();
      }
    });

    it('waits for a racing renewal and verifies the new order once under the original mutation receipt', async () => {
      const { first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      try {
        const { product, token, newOrder, day, request, snapshot, publisher, purchases, worker, events, container } =
          await paidSubscription(db);
        const mutations = container.get<BillingMutationService>(TYPES.BillingMutationService);
        const identity = { productCode: product, accountId: request.accountId, operationId: randomUUID(), kind: 'GooglePlay' as const };
        const execute = () => mutations.execute(identity, 'fingerprint', () => purchases.verify(product, request));
        const purchaseTokenHash = createHash('sha256').update(token).digest('hex');
        const eventId = await events.create({ provider: 'google_play', providerEventId: 'renewal',
          eventType: 'subscription_notification', payload: { purchaseTokenHash } });

        // Hold the worker's lease until the app's actual conditional UPDATE loses the race.
        let signalLocked!: () => void;
        let releasePublisher!: () => void;
        const locked = new Promise<void>(resolve => { signalLocked = resolve; });
        const release = new Promise<void>(resolve => { releasePublisher = resolve; });
        publisher.getPurchase.resetHistory();
        publisher.getPurchase.onFirstCall().callsFake(async () => {
          signalLocked();
          await release;
          snapshot.latestOrderId = newOrder;
          snapshot.expiryTime = new Date(Date.now() + 30 * day);
          return { ...snapshot };
        });
        const dao = container.get<GooglePlayPurchaseTokenDao>(TYPES.GooglePlayPurchaseTokenDao);
        const claim = dao.claimOperation.bind(dao);
        const attempts = sinon.stub(dao, 'claimOperation').callsFake(async (...args) => {
          const result = await claim(...args);
          if (!result) releasePublisher();
          return result;
        });
        const renewal = worker.processRtdn(eventId);
        try {
          await Promise.race([locked, renewal]);
          expect(await execute()).to.include({ fulfilled: true, subscriptionEntitled: true });
        } finally {
          releasePublisher();
          await renewal;
        }
        expect(attempts.callCount).to.be.at.least(3);
        expect((await mutations.reconcile(identity)).state).to.equal('succeeded');
        expect((await execute().catch(error => error)).code).to.equal('billing_mutation_already_recorded');
        expect(publisher.getPurchase.callCount).to.equal(3); // worker, app preflight, app under its own lease
        const orderHash = createHash('sha256').update(newOrder).digest('hex');
        expect(await dao.findToken(purchaseTokenHash)).to.include({ latest_order_id_hash: orderHash, operation_lock_id: null });
        expect(await db('billing_credit_grants')).to.have.length(2);
        expect(await db('billing_credit_grants').where({ source_id: 'google_play:production:' + purchaseTokenHash + ':' + orderHash })).to.have.length(1);
      } finally {
        await cleanup();
      }
    });

    it('rejects only the unclaimed verification receipt while another worker retains the lease', async () => {
      const { first: db, second, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      try {
        const { product, token, request, publisher, purchases, container } = await paidSubscription(db);
        const mutations = container.get<BillingMutationService>(TYPES.BillingMutationService);
        const identity = { productCode: product, accountId: request.accountId, operationId: randomUUID(), kind: 'GooglePlay' as const };
        const execute = () => mutations.execute(identity, 'fingerprint', () => purchases.verify(product, request));
        const purchaseTokenHash = createHash('sha256').update(token).digest('hex');
        const worker = new GooglePlayPurchaseTokenDao(second);
        const claim = await worker.claimOperation(purchaseTokenHash, 120_000);
        if (!claim) throw new Error('Expected the renewal worker to own the lease.');
        const before = await worker.findToken(purchaseTokenHash);
        publisher.getPurchase.resetHistory();
        try {
          expect(await execute().catch(error => error)).to.include({ status: 503, code: 'google_play_verification_not_started' });
          expect(await second('billing_mutation_receipts').where({ operation_id: identity.operationId }).first())
            .to.include({ state: 'rejected', failure_code: 'google_play_verification_not_started' });
          expect((await mutations.reconcile(identity)).state).to.equal('rejected');
          expect(await worker.findToken(purchaseTokenHash)).to.deep.equal(before);
          expect(await db('billing_credit_grants')).to.have.length(1);
        } finally {
          await worker.releaseOperationLock(purchaseTokenHash, claim.token);
        }
        expect((await execute().catch(error => error)).code).to.equal('billing_mutation_already_recorded');
        expect(publisher.getPurchase.callCount).to.equal(1); // preflight only
      } finally {
        await cleanup();
      }
    });

    it('keeps a busy error after a renewal credit commit uncertain', async () => {
      const { first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      try {
        const { product, request, purchases, snapshot, newOrder, day, container } = await paidSubscription(db);
        const mutations = container.get<BillingMutationService>(TYPES.BillingMutationService);
        const identity = { productCode: product, accountId: request.accountId, operationId: randomUUID(), kind: 'GooglePlay' as const };
        snapshot.latestOrderId = newOrder;
        snapshot.expiryTime = new Date(Date.now() + 30 * day);
        const tokens = container.get<GooglePlayPurchaseTokenRepository>(TYPES.GooglePlayPurchaseTokenRepository);
        const failure = new HttpError(503, 'Service Unavailable', 'Already processing', 'google_play_operation_busy');
        sinon.stub(tokens, 'markActivityReported').rejects(failure);
        const execute = () => mutations.execute(identity, 'fingerprint', () => purchases.verify(product, request));
        expect(await execute().catch(error => error)).to.equal(failure);
        expect(await db('billing_credit_grants')).to.have.length(2);
        expect((await mutations.reconcile(identity)).state).to.equal('uncertain');
        expect((await execute().catch(error => error)).code).to.equal('billing_mutation_already_recorded');
      } finally {
        await cleanup();
      }
    });

    it('recovers an earlier refunded subscription order after renewal and preserves the paid period on replay', async () => {
      const { first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      try {
        const { product, packageName, token, newOrder, day, request, snapshot, publisher, purchases, worker } = await paidSubscription(db);
        const oldGrant = await db('billing_credit_grants').first();
        await db('billing_credit_grants').where({ id: oldGrant.id }).update({ remaining_amount: 175 });
        snapshot.latestOrderId = newOrder;
        snapshot.expiryTime = new Date(Date.now() + 30 * day);
        await purchases.verify(product, request);
        const currentGrant = await db('billing_credit_grants').whereNot({ id: oldGrant.id }).first();

        // An incomplete provider response must not let an old refund cancel the active renewal.
        snapshot.latestOrderId = null;
        const incomplete = await purchases.verify(product, request).catch(error => error);
        expect(incomplete).to.include({ code: 'publisher_missing_subscription_order', retryable: true });
        expect(await db('billing_credit_grants')).to.have.length(2);
        const failure = await worker.sweepVoidedPurchases().catch(error => error);
        expect(failure.message).to.include('failed for 1 of 1');
        expect(await new GooglePlayPurchaseTokenDao(db).lastVoidSweep(packageName)).to.equal(null);
        expect((await db('billing_subscriptions').first()).status).to.equal('active');
        snapshot.latestOrderId = newOrder;

        expect((await worker.sweepVoidedPurchases()).applied).to.equal(1);
        expect((await worker.sweepVoidedPurchases()).applied).to.equal(0);
        await purchases.verify(product, request);
        const refunds = await db('billing_account_timeline_events').where({ event_type: 'google_play.purchase.voided' });
        expect(refunds).to.have.length(1);
        expect(refunds[0].severity).to.equal('warning');
        const historical = await db('billing_credit_grants').where({ id: oldGrant.id }).first();
        expect(historical.status).to.equal('revoked');
        expect(Number(historical.remaining_amount)).to.equal(0);
        const metadata = typeof historical.metadata_json === 'string' ? JSON.parse(historical.metadata_json) : historical.metadata_json;
        expect(metadata).to.include({ revokedAmount: 175, consumedAmount: 75 });
        const current = await db('billing_credit_grants').where({ id: currentGrant.id }).first();
        expect(current.status).to.equal('active');
        expect(Number(current.remaining_amount)).to.equal(250);
        expect(await db('billing_credit_grants')).to.have.length(2);
        expect((await db('billing_subscriptions').first()).status).to.equal('active');

        // An upgraded database may still contain an allowance keyed only by expiry.
        const prefix = String(currentGrant.source_id).slice(0, -64);
        await db('billing_credit_grants').where({ id: currentGrant.id }).update({ source_id: prefix + snapshot.expiryTime.toISOString() });
        const ambiguous = await purchases.verify(product, request).catch(error => error);
        expect(ambiguous.code).to.equal('google_play_period_identity_ambiguous');
        expect(await db('billing_credit_grants')).to.have.length(2);
        expect(Number((await db('billing_credit_grants').where({ id: currentGrant.id }).first()).remaining_amount)).to.equal(250);

        // A provider response without an order between a refund and a replay must preserve the refund.
        await db('billing_credit_grants').where({ id: currentGrant.id }).update({ source_id: currentGrant.source_id });
        publisher.listVoidedPurchases.resolves([{ purchaseToken: token, orderId: newOrder, voidedAt: new Date(),
          reason: 'refund', source: 'store', quantity: 1 }]);
        expect((await worker.sweepVoidedPurchases()).applied).to.equal(1);
        snapshot.latestOrderId = null;
        snapshot.purchaseState = 'expired';
        snapshot.rawProviderStatus = 'SUBSCRIPTION_STATE_EXPIRED';
        await purchases.verify(product, request);
        snapshot.latestOrderId = newOrder;
        snapshot.purchaseState = 'active';
        snapshot.rawProviderStatus = 'SUBSCRIPTION_STATE_ACTIVE';
        await purchases.verify(product, request);
        expect((await db('billing_subscriptions').first()).status).to.equal('canceled');
        expect((await db('billing_google_play_purchase_tokens').first()).voided_at).to.not.equal(null);
        expect(await db('billing_credit_grants').where({ status: 'active' })).to.have.length(0);

        snapshot.latestOrderId = 'later-paid-renewal';
        snapshot.expiryTime = new Date(Date.now() + 60 * day);
        await purchases.verify(product, request);
        expect((await db('billing_subscriptions').first()).status).to.equal('active');
        expect(await db('billing_credit_grants').where({ status: 'active' })).to.have.length(1);
      } finally {
        await cleanup();
      }
    });

    it('recovers order-less expired refunds using the paid period and exact legacy order', async () => {
      const { first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      try {
        const { product, packageName, request, purchases, worker, snapshot, publisher, token, newOrder, day } = await paidSubscription(db);
        const original = await db('billing_credit_grants').first();
        const unscoped = String(original.source_id).replace('google_play:production:', 'google_play:');
        await db('billing_credit_grants').where({ id: original.id }).update({ source_id: unscoped });
        await purchases.verify(product, request);
        expect(await db('billing_credit_grants')).to.have.length(1);
        snapshot.latestOrderId = newOrder;
        snapshot.expiryTime = new Date(Date.now() + day);
        await purchases.verify(product, request);
        const renewal = await db('billing_credit_grants').whereNot({ id: original.id }).first();

        snapshot.purchaseState = 'expired';
        snapshot.rawProviderStatus = 'SUBSCRIPTION_STATE_EXPIRED';
        snapshot.latestOrderId = null;
        await db('billing_google_play_purchase_tokens').update({ latest_order_id_hash: null });
        expect((await worker.sweepVoidedPurchases()).applied).to.equal(1);
        expect((await worker.sweepVoidedPurchases()).applied).to.equal(0);
        expect(await new GooglePlayPurchaseTokenDao(db).lastVoidSweep(packageName)).to.be.a('number');
        expect((await db('billing_credit_grants').where({ id: original.id }).first()).status).to.equal('revoked');
        expect(await db('billing_credit_grants').where({ id: renewal.id }).first()).to.deep.equal(renewal);
        expect((await db('billing_google_play_purchase_tokens').first()).voided_at).to.equal(null);

        // Refunding the last paid order, with the same order-less Publisher response, is also idempotent.
        publisher.listVoidedPurchases.resolves([{ purchaseToken: token, orderId: newOrder, voidedAt: new Date(),
          reason: 'refund', source: 'store', quantity: 1 }]);
        expect((await worker.sweepVoidedPurchases()).applied).to.equal(1);
        expect((await worker.sweepVoidedPurchases()).applied).to.equal(0);
        expect((await db('billing_subscriptions').first()).status).to.equal('canceled');
        expect(await db('billing_credit_grants').where({ status: 'revoked' })).to.have.length(2);
      } finally {
        await cleanup();
      }
    });

    for (const entry of ['app verification', 'worker reconciliation'] as const) {
      it(`keeps the refunded period canceled after order-less ${entry} precedes the refund`, async () => {
        const { first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
        try {
          const { product, request, snapshot, purchases, worker, newOrder } = await paidSubscription(db);
          const order = snapshot.latestOrderId;
          const tokenRow = await db('billing_google_play_purchase_tokens').first();
          // Older installations may have the paid order only in the subscription metadata.
          if (entry === 'worker reconciliation') {
            await db('billing_google_play_purchase_tokens').where({ id: tokenRow.id }).update({ latest_order_id_hash: null });
          }
          snapshot.latestOrderId = null;
          snapshot.purchaseState = 'expired';
          snapshot.rawProviderStatus = 'SUBSCRIPTION_STATE_EXPIRED';
          if (entry === 'app verification') await purchases.verify(product, request);
          else await purchases.reconcileToken(tokenRow.purchase_token_hash);
          expect((await worker.sweepVoidedPurchases()).applied).to.equal(1);
          snapshot.latestOrderId = order;
          snapshot.purchaseState = 'active';
          snapshot.rawProviderStatus = 'SUBSCRIPTION_STATE_ACTIVE';
          await purchases.verify(product, request);
          await purchases.reconcileToken(tokenRow.purchase_token_hash);
          expect((await db('billing_subscriptions').first()).status).to.equal('canceled');
          expect((await db('billing_google_play_purchase_tokens').first()).voided_at).to.not.equal(null);
          expect(await db('billing_credit_grants').where({ status: 'revoked' })).to.have.length(1);
          expect(await db('billing_credit_grants').where({ status: 'active' })).to.have.length(0);
          snapshot.latestOrderId = newOrder;
          await purchases.verify(product, request);
          expect((await db('billing_subscriptions').first()).status).to.equal('active');
          expect(await db('billing_credit_grants').where({ status: 'active' })).to.have.length(1);
        } finally {
          await cleanup();
        }
      });
    }

    it('applies a refund notification to its grant when neither record identifies a current order', async () => {
      const { first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      try {
        const { worker, snapshot, events } = await paidSubscription(db);
        const grant = await db('billing_credit_grants').first();
        const [, , purchaseTokenHash, orderIdHash] = String(grant.source_id).split(':');
        await db('billing_google_play_purchase_tokens').update({ latest_order_id_hash: null });
        await db('billing_subscriptions').update({ metadata_json: '{}' });
        const subscription = await db('billing_subscriptions').first();
        snapshot.purchaseState = 'expired';
        snapshot.rawProviderStatus = 'SUBSCRIPTION_STATE_EXPIRED';
        snapshot.latestOrderId = null;
        for (const id of ['orderless-notification', 'orderless-redelivery']) {
          const rowId = await events.create({ provider: 'google_play', providerEventId: id,
            eventType: 'voided_purchase_notification', payload: { purchaseTokenHash, orderIdHash } });
          await worker.processRtdn(rowId);
        }
        expect(await db('billing_subscriptions').first()).to.deep.equal(subscription);
        expect((await db('billing_credit_grants').where({ id: grant.id }).first()).status).to.equal('revoked');
        expect(await db('billing_account_timeline_events').where({ event_type: 'google_play.purchase.voided' })).to.have.length(1);
        expect((await db('billing_google_play_purchase_tokens').first()).voided_at).to.equal(null);
      } finally {
        await cleanup();
      }
    });

    it('blocks ambiguous legacy allowances on replay and refund and isolates test and production ownership', async () => {
      const { first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      try {
        const { product, request, purchases, worker, packageName } = await paidSubscription(db);
        const grant = await db('billing_credit_grants').first();
        const [, , token, order] = String(grant.source_id).split(':');
        const prefix = 'google_play:' + token + ':';
        const metadata = typeof grant.metadata_json === 'string' ? JSON.parse(grant.metadata_json) : grant.metadata_json;
        for (const [key, owner] of [[order, null], [token, 'production'], [new Date().toISOString(), 'production']]) {
          await db('billing_credit_grants').where({ id: grant.id }).update({
            source_id: prefix + key, metadata_json: JSON.stringify({ ...metadata, providerEnvironment: owner })
          });
          const conflict = await purchases.verify(product, request).catch(error => error);
          expect(conflict.code).to.equal('google_play_period_identity_ambiguous');
          const failure = await worker.sweepVoidedPurchases().catch(error => error);
          expect(failure.message).to.include('failed for 1 of 1');
          expect(await new GooglePlayPurchaseTokenDao(db).lastVoidSweep(packageName)).to.equal(null);
          expect(await db('billing_credit_grants')).to.have.length(1);
          expect((await db('billing_subscriptions').first()).status).to.equal('active');
          expect(Number((await db('billing_credit_grants').first()).remaining_amount)).to.equal(250);
        }
        // A positively identified test grant belongs to a different environment.
        await db('billing_credit_grants').where({ id: grant.id }).update({
          source_id: prefix + order, metadata_json: JSON.stringify({ ...metadata, providerEnvironment: 'test' })
        });
        const other = await db('billing_credit_grants').where({ id: grant.id }).first();
        await purchases.verify(product, request);
        expect(await db('billing_credit_grants')).to.have.length(2);
        expect((await worker.sweepVoidedPurchases()).applied).to.equal(1);
        expect(await db('billing_credit_grants').where({ id: grant.id }).first()).to.deep.equal(other);
      } finally {
        await cleanup();
      }
    });

    it('delivers once across app and RTDN, retires the settled pack and recovers a missed refund after five days', async () => {
      const { first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      try {
        const product = 'reconciliation_test';
        const packageName = 'com.example.reconciliation';
        const sku = 'credits';
        const order = 'fixture-order';
        const token = 'fixture-purchase';
        const tokenHash = createHash('sha256').update(token).digest('hex');
        const snapshot: GooglePlayPurchaseSnapshot = {
          providerEnvironment: 'production', productType: 'one_time', productId: sku,
          basePlanId: null, linkedPurchaseToken: null, latestOrderId: order,
          purchaseState: 'active', rawProviderStatus: 'PURCHASED', quantity: 1,
          acknowledgementState: 'pending', consumptionState: 'pending', purchaseTime: new Date(),
          expiryTime: null, cancelAtPeriodEnd: false, obfuscatedAccountId: null
        };
        const publisher = {
          getPurchase: sinon.stub().callsFake(async () => ({ ...snapshot })),
          consumeProduct: sinon.stub().callsFake(async () => { snapshot.consumptionState = 'completed'; }),
          listVoidedPurchases: sinon.stub()
        };
        const mapping = {
          provider: 'google_play', active: true, productCode: product, planCode: sku, providerProductId: sku,
          providerPriceId: 'one_time:' + sku, currency: 'usd', unitAmount: 499, priceVariantCode: 'default',
          metadata: { packageName, productType: 'one_time', creditAmount: 500 }
        };
        const container = await playContainer(db, packageName, mapping, publisher);
        await db('billing_products').insert({ product_code: product, name: 'Test credits', default_provider: 'google_play' });
        const purchases = container.get<GooglePlayPurchaseService>(TYPES.GooglePlayPurchaseService);
        const worker = container.get<GooglePlayReconciliationService>(TYPES.GooglePlayReconciliationService);
        const events = container.get<ProviderEventRepository>(TYPES.ProviderEventRepository);
        const dao = new GooglePlayPurchaseTokenDao(db);
        const account = { accountId: 'test-buyer', accountType: 'user' as const };
        snapshot.obfuscatedAccountId = (await purchases.purchaseContext(product, account)).obfuscatedAccountId;
        const verify = () => purchases.verify(product, { ...account, purchaseToken: token, productId: sku, productType: 'one_time' });
        const notify = async (id: string, eventType = 'one_time_product_notification') => {
          const eventId = await events.create({
            provider: 'google_play', providerEventId: id, eventType,
            payload: { purchaseTokenHash: tokenHash, orderIdHash: createHash('sha256').update(order).digest('hex') }
          });
          await worker.processRtdn(eventId);
        };

        const tokens = container.get<GooglePlayPurchaseTokenRepository>(TYPES.GooglePlayPurchaseTokenRepository);
        await tokens.storeToken({ purchaseToken: token, packageName, productId: sku, productType: 'one_time' });
        let signalLocked!: () => void;
        let releasePublisher!: () => void;
        const locked = new Promise<void>(resolve => { signalLocked = resolve; });
        const release = new Promise<void>(resolve => { releasePublisher = resolve; });
        publisher.getPurchase.onFirstCall().callsFake(async () => {
          signalLocked();
          await release;
          return { ...snapshot };
        });
        const receipt = sinon.stub(tokens, 'markActivityReported');
        receipt.onFirstCall().rejects(new Error('interrupted after credit commit'));
        receipt.callThrough();
        const processing = notify('racing-notification');
        try {
          await Promise.race([locked, processing]);
          const busy = await verify().catch(error => error);
          expect(busy.code).to.equal('google_play_operation_busy');
        } finally {
          releasePublisher();
          const interrupted = await processing.catch(error => error);
          expect(interrupted.message).to.equal('interrupted after credit commit');
        }
        expect(await db('billing_credit_grants')).to.have.length(1);
        await verify();
        const interruptedEvent = await events.find('google_play', 'racing-notification');
        await worker.processRtdn(Number(interruptedEvent!.id), 'admin');
        expect((await worker.reconcileDue()).checked).to.equal(1);
        await notify('first-delivery');
        await purchases.finalize(tokenHash);
        await verify();
        await reconciliationMigration.down(db);
        await reconciliationMigration.up(db);
        expect((await dao.findToken(tokenHash))?.reported_state).to.be.a('string');
        await db('billing_purchases').update({ updated_at: new Date(1000) });
        const before = await db('billing_purchases').first();
        await notify('redelivery');
        await verify();
        expect((await db('billing_purchases').first()).updated_at).to.deep.equal(before.updated_at);
        expect(await db('billing_purchases')).to.have.length(1);
        expect(await db('billing_account_timeline_events').where({ event_type: 'google_play.purchase.verified' })).to.have.length(1);
        expect(await db('billing_credit_grants')).to.have.length(1);
        expect(Number((await db('billing_credit_grants').first()).remaining_amount)).to.equal(500);
        expect((await worker.reconcileDue()).checked).to.equal(0);

        const day = 24 * 60 * 60_000;
        const lastSweep = Date.now() - 5 * day;
        const missedAt = new Date(lastSweep + day / 2);
        await dao.advanceVoidSweep(packageName, lastSweep);
        publisher.listVoidedPurchases.onFirstCall().rejects(new Error('publisher page unavailable'));
        publisher.listVoidedPurchases.callsFake(async ({ startTime }: { startTime?: Date }) =>
          !startTime || startTime <= missedAt ? [{ purchaseToken: token, orderId: order, voidedAt: missedAt,
            reason: 'refund', source: 'store', quantity: 1 }] : []);
        const failure = await worker.sweepVoidedPurchases().catch(error => error);
        expect(failure.message).to.equal('publisher page unavailable');
        expect(await dao.lastVoidSweep(packageName)).to.equal(lastSweep);
        publisher.getPurchase.onCall(publisher.getPurchase.callCount).rejects(new Error('authority unavailable'));
        const applyFailure = await worker.sweepVoidedPurchases().catch(error => error);
        expect(applyFailure.message).to.include('failed for 1 of 1');
        expect(await dao.lastVoidSweep(packageName)).to.equal(lastSweep);
        expect(await worker.sweepVoidedPurchases()).to.deep.equal({ checked: 1, applied: 1, failed: 0 });
        expect(publisher.listVoidedPurchases.secondCall.args[0].startTime.getTime()).to.equal(lastSweep);
        const coveredThrough = await dao.lastVoidSweep(packageName);
        await dao.advanceVoidSweep(packageName, lastSweep);
        expect(await dao.lastVoidSweep(packageName)).to.equal(coveredThrough);
        await notify('late-void', 'voided_purchase_notification');
        expect((await verify().catch(error => error)).code).to.equal('google_play_purchase_voided');
        expect(await db('billing_credit_grants')).to.have.length(1);
        const grant = await db('billing_credit_grants').first();
        expect(Number(grant.remaining_amount)).to.equal(0);
        expect(Number(grant.original_amount)).to.equal(500);
        expect((await db('billing_purchases').first()).status).to.equal('refunded');
        expect(await db('billing_account_timeline_events').where({ event_type: 'google_play.purchase.voided' })).to.have.length(1);
        expect(await db('billing_purchase_events')).to.have.length(1);
        const recovery = await events.find('google_play', 'voided-sweep:' + createHash('sha256').update(order).digest('hex'));
        expect(recovery).to.be.an('object');
        await worker.processRtdn(Number(recovery!.id), 'admin');
        expect(Number((await db('billing_credit_grants').first()).remaining_amount)).to.equal(0);
        expect(await db('billing_purchase_events')).to.have.length(1);
      } finally {
        await cleanup();
      }
    });
  });
}

async function paidSubscription(db: Knex) {
  const product = 'subscription_refunds';
  const packageName = 'com.example.subscription';
  const sku = 'personal';
  const token = 'subscription-token';
  const oldOrder = 'first-order';
  const newOrder = 'renewal-order';
  const day = 24 * 60 * 60_000;
  const request = { accountId: 'owner', accountType: 'user' as const, productId: sku,
    productType: 'subscription' as const, purchaseToken: token };
  const snapshot: GooglePlayPurchaseSnapshot = {
    providerEnvironment: 'production', productId: sku, productType: 'subscription', basePlanId: 'monthly',
    latestOrderId: oldOrder, purchaseState: 'active', rawProviderStatus: 'SUBSCRIPTION_STATE_ACTIVE',
    acknowledgementState: 'completed', consumptionState: 'not_required', linkedPurchaseToken: null, quantity: 1,
    obfuscatedAccountId: null, purchaseTime: new Date(Date.now() - 30 * day), expiryTime: new Date(),
    cancelAtPeriodEnd: false
  };
  const mapping = {
    provider: 'google_play', active: true, productCode: product, planCode: sku, providerProductId: sku,
    providerPriceId: 'subscription:personal:monthly', metadata: { packageName, productType: 'subscription', basePlanId: 'monthly' }
  };
  const publisher = {
    getPurchase: sinon.stub().callsFake(async () => ({ ...snapshot })),
    listVoidedPurchases: sinon.stub().resolves([{ purchaseToken: token, orderId: oldOrder, voidedAt: new Date(),
      reason: 'refund', source: 'store', quantity: 1 }])
  };
  const container = await playContainer(db, packageName, mapping, publisher);
  await db('billing_products').insert({ product_code: product, name: 'Subscription refunds', default_provider: 'google_play' });
  const purchases = container.get<GooglePlayPurchaseService>(TYPES.GooglePlayPurchaseService);
  const worker = container.get<GooglePlayReconciliationService>(TYPES.GooglePlayReconciliationService);
  snapshot.obfuscatedAccountId = (await purchases.purchaseContext(product, request)).obfuscatedAccountId;
  await purchases.verify(product, request);
  const events = container.get<ProviderEventRepository>(TYPES.ProviderEventRepository);
  return { product, packageName, token, newOrder, day, request, snapshot, publisher, purchases, worker, events, container };
}

async function playContainer(
  db: Knex,
  packageName: string,
  mapping: { metadata: { productType: string } },
  publisher: { getPurchase: sinon.SinonStub; listVoidedPurchases: sinon.SinonStub }
) {
  const container = createContainer();
  const key = randomBytes(32).toString('base64');
  const vault = new AesGcmGooglePlayTokenVault({ getNumber: () => 1, getOptionalString: () => key } as never);
  const entitlements = mapping.metadata.productType === 'subscription'
    ? [{ featureKey: 'usage.ai_credits.monthly', value: { value: 250 } },
       { featureKey: 'usage.ai_credits.rollover', value: { value: true } }]
    : [{ featureKey: 'usage.ai_credits.topup', value: { value: 500 } }];
  for (const [id, value] of [
    [TYPES.Knex, db], [TYPES.CreateCheckoutSessionUseCase, {}], [TYPES.GooglePlayPublisher, publisher],
    [TYPES.GooglePlayTokenVault, vault],
    [TYPES.GooglePlayOptions, { enabled: true, packageName, reconciliation: { batchSize: 10, voidedLookbackHours: 72 } }],
    [TYPES.ProviderMappingRepository, {
      listActiveByProduct: async () => [mapping], findActiveByProviderPrice: async () => mapping
    }],
    [TYPES.EntitlementRepository, { list: async () => entitlements }],
    [TYPES.JobQueue, { enqueue: async () => undefined }]
  ] as const) {
    await container.unbind(id);
    container.bind(id).toConstantValue(value);
  }
  return container;
}
