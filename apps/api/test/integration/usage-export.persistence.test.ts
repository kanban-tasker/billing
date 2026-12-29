import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import sinon from 'sinon';
import { up as exportMigration } from '../../src/db/migrations/20260919000200_usage_export_claims.js';
import { UsageDao } from '../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { up as usageMigration } from '../../src/db/migrations/20260515000100_usage_credits_and_metronome.js';
import { configService } from '../../src/config.js';
import { WorkLeaseDao } from '../../src/modules/jobs/infrastructure/persistence/WorkLeaseDao.js';

const url = process.env.INTEGRITY_DATABASE_URL;

for (const client of ['sqlite', 'pg'] as const) {
  const suite = client === 'pg' && !url ? describe.skip : describe;

  suite(`UsageExportClaims ${client}`, function () {
    this.timeout(15_000);
    let a: Knex;
    let b: Knex;
    let admin: Knex | undefined;
    let schema: string;
    let first: UsageDao;
    let second: UsageDao;
    beforeEach(async () => {
      if (client === 'pg') {
        if (!url || !new URL(url).pathname.startsWith('/billing_integrity'))
          throw new Error('Disposable database required.');
        schema = 'expiry_' + randomUUID().replaceAll('-', '');
        admin = knex({ client: 'pg', connection: url });
        await admin.schema.createSchema(schema);
        a = knex({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 3 } });
        b = knex({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 3 } });
      } else {
        a = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
        b = a;
      }
      await a.schema.createTable('billing_accounts', (table) => {
        table.increments('id');
        table.string('product_code');
        table.timestamp('deleted_at');
        table.string('external_account_id');
      });
      await a.schema.createTable('billing_subscriptions', (table) => {
        table.increments('id');
        table.integer('billing_account_id');
        table.string('product_code');
        table.string('status');
        table.timestamp('current_period_end');
        table.timestamp('updated_at');
      });
      await usageMigration(a);
      await a('billing_accounts').insert({ id: 1, product_code: 'test' });
      await exportMigration(a);
      await a('billing_usage_events').insert({
        usage_event_id: 'stable-usage-event',
        product_code: 'test',
        billing_account_id: 1,
        external_account_id: 'test-account',
        meter_code: 'credits',
        feature_key: 'test',
        quantity: 1
      });
      await a('billing_usage_outbox').insert({ usage_event_id: 'stable-usage-event', sink: 'metronome' });
      first = new UsageDao(a);
      second = new UsageDao(b);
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

    it('claims an event exclusively across competing independent connections', async () => {
      const claims = (
        await Promise.all([first.claimOutbox('metronome', 1, 'a'), second.claimOutbox('metronome', 1, 'b')])
      ).flat();
      expect(claims).to.have.length(1);
      expect(Number((await a('billing_usage_outbox').first()).attempts)).to.equal(1);
    });

    it('rejects stale completion, failure and renewal after another owner succeeds', async () => {
      const [old] = await first.claimOutbox('metronome', 1, 'a');
      expect(old).not.to.equal(undefined);
      await a('billing_usage_outbox').update({ locked_until: new Date(Date.now() - 1000) });
      expect(await first.renewOutbox(Number(old!.outbox.id), old!.claim)).to.equal(false);
      const [current] = await second.claimOutbox('metronome', 1, 'b');
      expect(current!.claim.token).not.to.equal(old!.claim.token);
      expect(await second.markOutboxExported(Number(current!.outbox.id), current!.claim)).to.equal(true);
      expect(await first.markOutboxExported(Number(old!.outbox.id), old!.claim)).to.equal(false);
      expect(
        await first.markOutboxFailed(Number(old!.outbox.id), old!.claim, new Error('late failure'), true)
      ).to.equal(false);
      expect((await a('billing_usage_outbox').first()).status).to.equal('exported');
    });

    it('does not allow administrative retry to bypass an active owner', async () => {
      const [claimed] = await first.claimOutbox('metronome', 1, 'a');
      await a('billing_usage_outbox').update({ last_error: 'previous failure' });
      expect(await second.retryOutbox(Number(claimed!.outbox.id))).to.equal(0);
      expect(await second.claimOutbox('metronome', 1, 'b')).to.have.length(0);
    });

    it('keeps the retry bound and original identity after operator replay', async () => {
      const max = configService.getNumber('usage.exporter.maxAttempts');
      for (let index = 0; index < max; index++) {
        expect(await first.claimOutbox('metronome', 1, 'a')).to.have.length(1);
        await a('billing_usage_outbox').update({ locked_until: new Date(Date.now() - 1000) });
      }
      expect(await second.claimOutbox('metronome', 1, 'b')).to.have.length(0);
      const exhausted = await a('billing_usage_outbox').first();
      expect(exhausted.status).to.equal('dead_letter');
      expect(await second.retryOutbox(Number(exhausted.id))).to.equal(1);
      expect(await second.claimOutbox('metronome', 1, 'b')).to.have.length(0);
      const after = await a('billing_usage_outbox').first();
      expect(after.usage_event_id).to.equal('stable-usage-event');
      expect(Number(after.attempts)).to.equal(max);
      expect(Number(after.cycle_attempts)).to.equal(max);
      expect(after.status).to.equal('dead_letter');
    });

    it('uses database timestamp precision when an exhausted replay is already due', async () => {
      const max = configService.getNumber('usage.exporter.maxAttempts');

      await a('billing_usage_outbox').update({ status: 'dead_letter', attempts: max, cycle_attempts: max });

      const exhausted = await a('billing_usage_outbox').first();

      expect(await second.retryOutbox(Number(exhausted.id))).to.equal(1);

      const due = client === 'pg'
        ? a.raw("date_trunc('milliseconds', clock_timestamp()) - interval '1 second' + interval '500 microseconds'")
        : new Date(Date.now() - 1000);

      await a('billing_usage_outbox').update({ next_attempt_at: due });

      const replay = await a('billing_usage_outbox').first();
      // PostgreSQL preserves fractional milliseconds that its JS Date readback truncates.
      const sampledClock = new Date(replay.next_attempt_at);

      sinon.stub(WorkLeaseDao.prototype, 'now').resolves(sampledClock);

      expect(await second.claimOutbox('metronome', 1, 'b')).to.have.length(0);

      const after = await a('billing_usage_outbox').first();

      expect(after.usage_event_id).to.equal('stable-usage-event');
      expect(Number(after.attempts)).to.equal(max);
      expect(Number(after.cycle_attempts)).to.equal(max);
      expect(after.status).to.equal('dead_letter');
    });

    it('holds old events for operator review instead of replaying beyond the deduplication window', async () => {
      await a('billing_usage_events').update({ occurred_at: new Date(Date.now() - 31 * 86400_000) });
      expect(await first.claimOutbox('metronome', 1, 'a')).to.have.length(0);
      expect((await a('billing_usage_outbox').first()).status).to.equal('dead_letter');
    });
  });
}
