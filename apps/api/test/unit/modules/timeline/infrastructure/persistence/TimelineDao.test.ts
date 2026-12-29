import { expect } from 'chai';
import knex from 'knex';
import type { Knex } from 'knex';
import { TimelineDao } from '../../../../../../src/modules/timeline/infrastructure/persistence/TimelineDao.js';

describe('TimelineDao', () => {
  let db: Knex;
  let dao: TimelineDao;

  beforeEach(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.raw('PRAGMA foreign_keys = ON');
    await db.schema.createTable('billing_accounts', (table) => {
      table.increments('id').primary();
      table.string('product_code').notNullable();
      table.string('external_account_id').notNullable();
    });
    await db.schema.createTable('billing_account_timeline_events', (table) => {
      table.increments('id').primary();
      table.string('product_code', 120).notNullable();
      table.integer('billing_account_id').references('id').inTable('billing_accounts').onDelete('SET NULL');
      table.string('external_account_id', 240);
      table.timestamp('event_time').notNullable().defaultTo(db.fn.now());
      table.string('category', 80).notNullable();
      table.string('event_type', 160).notNullable();
      table.string('provider', 40);
      table.string('provider_resource_id', 240);
      table.string('related_resource_type', 120);
      table.string('related_resource_id', 240);
      table.string('provider_dashboard_url', 1024);
      table.string('severity', 40).notNullable().defaultTo('info');
      table.text('summary').notNullable();
      table.text('metadata_json').notNullable().defaultTo('{}');
      table.timestamp('created_at').notNullable().defaultTo(db.fn.now());
    });
    dao = new TimelineDao(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('records stale provider timeline events without a missing billing account foreign key', async () => {
    const event = await dao.append({
      productCode: 'example_notes',
      billingAccountId: 1,
      externalAccountId: 'user-1',
      category: 'payment',
      eventType: 'invoice.payment_succeeded',
      provider: 'stripe',
      providerResourceId: 'in_123',
      summary: 'Invoice payment succeeded',
      metadata: { providerInvoiceId: 'in_123' }
    });

    expect(event.billing_account_id).to.equal(null);
    expect(JSON.parse(String(event.metadata_json))).to.deep.include({
      providerInvoiceId: 'in_123',
      staleBillingAccountId: 1
    });
  });
});
