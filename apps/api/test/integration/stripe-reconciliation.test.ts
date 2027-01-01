import assert from 'node:assert/strict';
import type Stripe from 'stripe';
import { StripeProviderAdapter } from '../../src/modules/providers/infrastructure/stripe/StripeProviderAdapter.js';
import { ReconciliationService } from '../../src/modules/reconciliation/application/ReconciliationService.js';
import { ReconciliationDao } from '../../src/modules/reconciliation/infrastructure/persistence/ReconciliationDao.js';
import { ReconciliationRepositoryImpl } from '../../src/modules/reconciliation/infrastructure/persistence/ReconciliationRepositoryImpl.js';
import { TimelineService } from '../../src/modules/timeline/application/TimelineService.js';
import { TimelineDao } from '../../src/modules/timeline/infrastructure/persistence/TimelineDao.js';
import { TimelineRepositoryImpl } from '../../src/modules/timeline/infrastructure/persistence/TimelineRepositoryImpl.js';
import { disposableDatabase } from './fixtures/disposable-database.js';

function event(id: string, type: string, product = 'example_notes') {
  return { id, type, data: { object: { metadata: { product_code: product } } } };
}

for (const client of ['sqlite', 'pg'] as const) {
  const suite = client === 'pg' && !process.env.INTEGRITY_DATABASE_URL ? describe.skip : describe;
  suite(`Stripe reconciliation on ${client}`, function () {
    this.timeout(30_000);

    it('counts profile changes separately while preserving missing subscription and payment alerts', async () => {
      const { first: db, cleanup } = await disposableDatabase(client, process.env.INTEGRITY_DATABASE_URL);
      try {
        const events = [
          event('evt_1', 'customer.created'),
          event('evt_2', 'customer.updated'),
          event('evt_3', 'customer.updated', 'example_boards')
        ];
        const empty = { list: async () => ({ data: [] }) };
        const adapter = new StripeProviderAdapter({
          events: { list: async () => ({ data: events }) },
          subscriptions: empty, checkout: { sessions: empty }, refunds: empty, disputes: empty
        } as unknown as Stripe);
        const service = new ReconciliationService(
          new ReconciliationRepositoryImpl(new ReconciliationDao(db)),
          { isEnabled: () => true, getProvider: () => adapter },
          new TimelineService(new TimelineRepositoryImpl(new TimelineDao(db)))
        );

        const first = await service.run({ provider: 'stripe' });
        assert.equal(first.status, 'completed');
        assert.equal(first.checkedCount, 3);
        assert.equal(first.driftCount, 0);
        assert.equal(first.repairedCount, 0);
        assert.deepEqual(first.metadata, {
          notIngestedProviderEvents: { count: 3, byEventType: { 'customer.created': 1, 'customer.updated': 2 } }
        });
        assert.deepEqual(await service.listItems(first.id), []);

        events.push(event('evt_sub', 'customer.subscription.updated'), event('evt_pay', 'invoice.payment_failed'));
        const second = await service.run({ provider: 'stripe' });
        assert.equal(second.checkedCount, 5);
        assert.equal(second.driftCount, 2);
        assert.equal(second.repairedCount, 0);
        const alerts = await service.listItems(second.id);
        assert.deepEqual(alerts.map(item => item.providerResourceId).sort(), ['evt_pay', 'evt_sub']);
        const severities = await db('billing_account_timeline_events').orderBy('id').pluck('severity');
        assert.deepEqual(severities, ['info', 'warning']);
        assert.equal(await db('billing_provider_events').first(), undefined);
      } finally {
        await cleanup();
      }
    });
  });
}
