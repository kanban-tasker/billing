import * as meterMigration from '../../src/db/migrations/20261231000100_billing_activity_meter_units.js';
import { expect } from 'chai';
import type { Knex } from 'knex';
import { createContainer } from '../../src/di/inversify.config.js';
import { TYPES } from '../../src/di/types.js';
import type { UsageService } from '../../src/modules/usage/application/UsageService.js';
import type { TimelineService } from '../../src/modules/timeline/application/TimelineService.js';
import type { BillingActivityBackfillService } from '../../src/modules/billing-activity/application/BillingActivityBackfillService.js';
import type { BillingActivityService } from '../../src/modules/billing-activity/application/BillingActivityService.js';
import { grantCreditsWithHistory } from '../../src/modules/usage/infrastructure/persistence/TransactionalCreditGrant.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

const productCode = 'example_sketch';
const base = { productCode, billingAccountId: 7, planCode: 'canvas', providerEnvironment: 'sandbox' };
const monthly = { ...base, provider: 'stripe', providerSubscriptionId: 'monthly-example', periodKey: 'period-1' };
const event = 'credit_grant.monthly_subscription';
const activities = 'billing_activity_events';
const grants = 'billing_credit_grants';
const timeline = 'billing_account_timeline_events';

for (const client of ['sqlite', 'pg'] as const) {
  (client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe)('Grant history on ' + client, function () {
    this.timeout(30000);
    let db: Knex;
    let cleanup: () => Promise<void>;
    let usage: UsageService;
    let feed: BillingActivityService;
    let history: TimelineService;
    let repair: BillingActivityBackfillService;

    beforeEach(async () => {
      ({ first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL));
      for (const code of [productCode, 'another_product']) {
        await db('billing_products').insert({ product_code: code, name: code, default_provider: 'stripe' });
      }
      await db('billing_accounts').insert([7, 8, 9].map(id => ({
        id, product_code: id === 9 ? 'another_product' : productCode,
        external_account_type: 'user', external_account_id: 'member-' + id
      })));
      const c = createContainer();
      for (const [id, value] of [
        [TYPES.Knex, db],
        [TYPES.UsageOptions, { defaultMeter: 'render_units', enabled: true }],
        [TYPES.EntitlementRepository, { list: async () => [
          { featureKey: 'usage.ai_credits.monthly', value: { value: 250 } },
          { featureKey: 'usage.ai_credits.topup', value: { value: 1000 } }
        ] }]
      ] as const) {
        await c.unbind(id);
        c.bind(id).toConstantValue(value);
      }
      usage = c.get<UsageService>(TYPES.UsageService);
      feed = c.get<BillingActivityService>(TYPES.BillingActivityService);
      history = c.get<TimelineService>(TYPES.TimelineService);
      repair = c.get<BillingActivityBackfillService>(TYPES.BillingActivityBackfillService);
    });

    afterEach(async () => { await cleanup(); });

    it('persists one allowance, one account entry and one detailed activity across retries and renewal', async () => {
      await usage.grantSubscriptionCredits(monthly);
      const first = await db(activities).select('*');
      expect(first.map(row => row.activity_type)).deep.equal(['credit_grant']);
      expect(first[0]).include({ status: 'active', currency: 'render_units', event_type: event });
      expect(Number(first[0].amount)).equal(250);
      await usage.grantSubscriptionCredits(monthly);
      expect(await db(grants)).length(1);
      expect(Number((await db(grants).first()).remaining_amount)).equal(250);
      expect(await db(timeline)).length(1);
      expect(await db(timeline).first()).include({ category: 'entitlement', event_type: event });
      await usage.grantSubscriptionCredits({ ...monthly, periodKey: 'period-2' });
      expect(await db(grants)).length(2);
      expect(await db(timeline)).length(2);
      expect(await db(activities)).length(2);
    });

    it('keeps the original grant time and quantity snapshot when a spent pack is delivered again', async () => {
      const pack = { ...base, provider: 'stripe', providerObjectId: 'pack-retry', purchaseId: 12 };
      await usage.grantPurchaseCredits(pack);
      const before = await db(activities).first();
      const created = new Date('2025-04-03T02:01:00Z');
      await db(grants).update({ remaining_amount: 73, created_at: created });
      await usage.grantPurchaseCredits(pack);
      expect(await db(activities)).deep.equal([before]);
      expect(await db(timeline)).length(1);
      // An interrupted first delivery may leave the ledger ahead of the feed.
      await db(activities).del();
      await usage.grantPurchaseCredits(pack);
      expect(await feed.list({})).length(1);
      expect((await feed.list({}))[0]).include({ occurredAt: created.toISOString(), amount: 1000 });
      expect(await db(timeline)).length(1);
      expect(Number((await db(grants).first()).remaining_amount)).equal(73);
    });

    it('collapses simultaneous deliveries by grant, while retaining each distinct credit pack and reversal', async () => {
      await Promise.all([usage.grantSubscriptionCredits(monthly), usage.grantSubscriptionCredits(monthly)]);
      for (const table of [grants, activities, timeline]) expect(await db(table)).length(1);
      const pack = { ...base, provider: 'google_play', providerObjectId: 'unique-pack', purchaseId: 1 };
      await usage.grantPurchaseCredits(pack);
      await usage.grantPurchaseCredits(pack);
      await usage.revokeUnspentPurchaseCredits({ ...pack, reason: 'Synthetic refund' });
      await repair.backfillActivity();
      expect(await db(grants)).length(2);
      expect(await db(timeline)).length(2);
      expect((await feed.list({ activityType: 'credit_grant' })).map(row => row.eventType))
        .to.have.members([event, 'credit_grant.purchased_topup', 'credit_grant.revoked']);
      expect(await feed.list({ activityType: 'payment' })).length(0);
    });

    it('records and recovers a full length custom meter without truncation', async () => {
      await meterMigration.down(db);
      await meterMigration.up(db);
      const meterCode = 'a'.repeat(120);
      await usage.grantToAccount(productCode, 'member-7', {
        grantType: 'admin_grant', sourceId: 'custom-meter', amount: 250, meterCode
      });
      expect((await feed.list({}))[0]).include({ currency: meterCode, amount: 250 });
      if (client === 'pg') {
        expect(await meterMigration.down(db).catch((error: Error) => error.message)).to.include('without losing');
      }
      const created = new Date('2025-06-30T12:34:56Z');
      await db(grants).update({ created_at: created });
      await db(activities).del();
      await repair.backfillActivity();
      expect((await feed.list({}))[0]).include({ currency: meterCode, amount: 250, occurredAt: created.toISOString() });
      expect(await db(grants)).length(1);
    });

    it('restores missing activity from the ledger once, leaving existing details, timestamps and balances alone', async () => {
      await usage.grantSubscriptionCredits(monthly);
      await usage.grantPurchaseCredits({ ...base, provider: 'google_play', providerObjectId: 'pack', purchaseId: 11 });
      await usage.grantToAccount(productCode, 'member-8', { grantType: 'admin_grant', sourceId: 'extra', amount: 250 });
      await usage.grantToAccount('another_product', 'member-9', { grantType: 'promo', sourceId: 'extra', amount: 250 });
      const before = await db(grants).orderBy('id');
      expect(before).length(4);
      const saved = await db(activities).where({ activity_type: 'credit_grant' }).orderBy('id');
      expect(saved).length(4);
      await db(activities).where({ id: saved[1].id }).del();
      await repair.backfillActivity();
      const after = await db(activities).orderBy('id');
      expect(after).length(4);
      expect(after.slice(0, 3)).deep.equal([saved[0], saved[2], saved[3]]);
      expect(after[3]).include({ activity_type: 'credit_grant', currency: 'render_units', provider: 'google_play',
        event_type: 'credit_grant.purchased_topup', status: 'active' });
      expect(Number(after[3].amount)).equal(1000);
      await repair.backfillActivity();
      expect(await db(activities).orderBy('id')).deep.equal(after);
      expect(await db(grants).orderBy('id')).deep.equal(before);
      expect(await db(timeline)).length(4);
    });

    it('preserves the transactional path including rollback, retries and a recovered Apple period', async () => {
      const input = await usage.prepareSubscriptionCredits({ ...monthly, provider: 'apple', periodKey: 'recovered' });
      expect(input).not.equal(null);
      const attempt = db.transaction(async trx => {
        await grantCreditsWithHistory(trx, input!);
        throw new Error('synthetic interruption');
      });
      expect(await attempt.catch((e: Error) => e.message)).equal('synthetic interruption');
      for (const table of [grants, activities, timeline]) expect(await db(table)).length(0);
      for (let i = 0; i < 2; i++) await db.transaction(trx => grantCreditsWithHistory(trx, input!));
      await repair.backfillActivity();
      for (const table of [grants, activities, timeline]) expect(await db(table)).length(1);
      expect(await db(activities).first()).include({ activity_type: 'credit_grant', provider: 'apple' });
    });

    it('hides only an exact legacy mirror before filtering and limiting, without deleting audit data', async () => {
      await usage.grantSubscriptionCredits(monthly);
      const canonical = await db(activities).first();
      const legacy = {
        productCode, billingAccountId: 7, externalAccountId: 'member-7', provider: 'stripe',
        activityType: 'payment', eventType: event, relatedResourceType: 'credit_grant',
        relatedResourceId: canonical.related_resource_id, title: '250 render_units granted.',
        summary: '250 render_units granted.', status: 'processed', occurredAt: new Date(Date.now() + 10000)
      } as const;
      const duplicate = await feed.record(legacy);
      const rows = await db(activities).orderBy('id');
      expect(rows).length(2);
      expect((await feed.list({ limit: 1 }))[0]?.activityType).equal('credit_grant');
      expect(await feed.list({ activityType: 'payment' })).length(0);
      expect(await db(activities).orderBy('id')).deep.equal(rows);
      for (const id of [canonical.id, duplicate.id]) {
        await db(activities).where({ id }).update({ external_account_id: null });
        expect(await feed.list({ activityType: 'payment' })).length(0);
        await db(activities).where({ id }).update({ external_account_id: legacy.externalAccountId });
      }
      for (const update of [
        { product_code: 'another_product' }, { billing_account_id: 8 }, { external_account_id: 'member-8' },
        { amount: 599, currency: 'usd' }, { provider_resource_id: 'invoice-1' }, { status: 'failed' },
        { event_type: 'credit_grant.revoked' }, { provider: 'paypal' }, { dedupe_key: 'different' },
        { related_resource_id: '99' }, { summary: 'Separate event' }
      ]) {
        await db(activities).where('id', duplicate.id).update(update);
        expect(await feed.list({ activityType: 'payment' }), JSON.stringify(update)).length(1);
        await db(activities).where('id', duplicate.id).update(rows[1]);
      }
      await db(activities).where('id', canonical.id).del();
      expect(await feed.list({ activityType: 'payment' })).length(1);
      await repair.backfillActivity();
      expect(await feed.list({ activityType: 'payment' })).length(0);
      expect(await db(activities).where('id', duplicate.id).first()).deep.equal(rows[1]);
    });

    it('keeps the original event on a late backfill and reuses a legacy keyless timeline row', async () => {
      await usage.grantSubscriptionCredits(monthly);
      await db(timeline).update({ deduplication_key: null });
      await usage.grantSubscriptionCredits(monthly);
      expect(await db(timeline)).length(1);
      const existing = await db(activities).first();
      await feed.record({ dedupeKey: existing.dedupe_key, insertOnly: true, productCode, billingAccountId: 7,
        eventType: event, activityType: 'credit_grant', title: 'Stale metadata' });
      expect(await db(activities).first()).deep.equal(existing);
      await db(activities).del();
      await db('billing_accounts').where({ id: 7 }).update({ deleted_at: new Date() });
      await repair.backfillActivity();
      expect(await db(activities)).length(0);
    });

    it('keeps real payments, refunds, disputes and unrelated account history on replay', async () => {
      await usage.grantSubscriptionCredits(monthly);
      for (const category of ['payment', 'refund', 'dispute']) {
        await history.append({ ...base, category, eventType: category + '.posted', summary: 'Posted',
          provider: 'stripe', relatedResourceType: 'invoice', relatedResourceId: 1 });
      }
      await history.append({ ...base, category: 'entitlement', eventType: 'feature.enabled',
        relatedResourceType: 'feature', relatedResourceId: 1, summary: 'Enabled' });
      await repair.backfillActivity();
      expect((await feed.list({ activityType: 'payment' })).map(row => row.eventType)).include('payment.posted');
      expect(await feed.list({ activityType: 'refund' })).length(1);
      expect(await feed.list({ activityType: 'dispute' })).length(1);
      expect(await db(activities).where({ event_type: event })).length(1);
      expect(await db(timeline)).length(5);
    });
  });
}
