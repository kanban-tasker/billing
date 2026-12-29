import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fork, type ChildProcess } from 'node:child_process';
import knex, { type Knex } from 'knex';
import Metronome from '@metronome/sdk';
import { up as migrateUsage } from '../../src/db/migrations/20260515000100_usage_credits_and_metronome.js';
import { up as migrateClaims } from '../../src/db/migrations/20260919000200_usage_export_claims.js';

const enabled = process.env.BILLING_RUN_METRONOME_ACCEPTANCE === 'true';
(enabled ? describe : describe.skip)('Metronome external export acceptance', function () {
  this.timeout(180_000);
  let admin: Knex;
  let db: Knex;
  let provider: Metronome;
  let schema: string;
  let customerId: string;
  let metricId: string;
  let key: string;
  const run = randomUUID();
  const account = `acceptance-${run}`;
  const children: ChildProcess[] = [];
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  const started = day.toISOString();
  const ended = new Date(day.getTime() + 86400_000).toISOString();

  function launch(loseResponse = false) {
    const child = fork(new URL('./fixtures/metronome-export-process.mjs', import.meta.url), [], {
      execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { ...process.env, NODE_OPTIONS: '', METRONOME_API_KEY: key,
        METRONOME_ACCEPTANCE_SCHEMA: schema, METRONOME_ACCEPTANCE_LOSE_RESPONSE: String(loseResponse),
        BILLING_CONFIG_jobs_queue_leaseDurationMs: '3000', BILLING_CONFIG_jobs_queue_leaseRenewalMs: '500' }
    });
    children.push(child);
    return child;
  }

  function message(child: ChildProcess, kind: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('Exporter process message timed out.')), 30_000);
      const onMessage = (value: Record<string, unknown>) => {
        if (value.kind === kind) finish(undefined, value);
      };
      const onExit = () => finish(new Error('Exporter exited before its expected result.'));
      function finish(error?: Error, value?: Record<string, unknown>) {
        clearTimeout(timer);
        child.off('message', onMessage);
        child.off('exit', onExit);
        if (error) reject(error);
        else resolve(value!);
      }
      child.on('message', onMessage);
      child.once('exit', onExit);
    });
  }

  async function seed(quantity: number) {
    const id = randomUUID();
    await db.transaction(async (trx) => {
      await trx('billing_usage_events').insert({ usage_event_id: id, product_code: 'metronome_acceptance',
        billing_account_id: 1, external_account_id: account, meter_code: 'ai_credits', feature_key: 'ai.chat',
        quantity, metadata_json: JSON.stringify({ acceptance_run: run, credits: 999, account_id: 'untrusted' }) });
      await trx('billing_usage_outbox').insert({ usage_event_id: id, sink: 'metronome' });
    });
    return id;
  }

  before(async () => {
    const url = process.env.INTEGRITY_DATABASE_URL;
    const keyFile = process.env.INTEGRITY_METRONOME_KEY_FILE;
    if (process.env.METRONOME_CONFIRMED_SANDBOX !== 'true' || !keyFile || !url ||
      !new URL(url).pathname.startsWith('/billing_integrity')) throw new Error('Confirmed sandbox and disposable database required.');
    key = readFileSync(keyFile, 'utf8').trim();
    if (!key) throw new Error('Sandbox credentials are missing.');
    provider = new Metronome({ bearerToken: key, timeout: 20_000, maxRetries: 0, logLevel: 'off' });
    schema = 'metronome_' + run.replaceAll('-', '');
    admin = knex({ client: 'pg', connection: url });
    await admin.schema.createSchema(schema);
    db = knex({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 3 } });
    await db.schema.createTable('billing_accounts', (table) => { table.increments('id'); });
    await migrateUsage(db);
    await migrateClaims(db);
    await db('billing_accounts').insert({ id: 1 });
    customerId = (await provider.v1.customers.create({ name: `Billing isolated acceptance ${run}`,
      ingest_aliases: [`metronome_acceptance:${account}`] })).data.id;
    metricId = (await provider.v1.billableMetrics.create({ name: `Billing isolated acceptance credits ${run}`,
      aggregation_type: 'SUM', aggregation_key: 'credits', event_type_filter: { in_values: ['ai_action'] },
      property_filters: [{ name: 'credits', exists: true }, { name: 'acceptance_run', in_values: [run] }] })).data.id;
  });

  after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        child.kill('SIGKILL');
        await exited;
      }
    }
    await db?.destroy();
    if (admin) { await admin.schema.dropSchemaIfExists(schema, true); await admin.destroy(); }
    // Only resources created by this run are archived; provider evidence remains readable.
    if (metricId) await provider.v1.billableMetrics.archive({ id: metricId });
    if (customerId) await provider.v1.customers.archive({ id: customerId });
  });

  it('reconciles concurrent exports and real accepted-response loss to exactly one external usage effect', async () => {
    const ids = [await seed(3), await seed(4)];
    const results = await Promise.all([message(launch(), 'completed'), message(launch(), 'completed')]);
    expect(results.reduce((sum, value) => sum + Number(value.exported), 0)).to.equal(2);
    expect(results.reduce((sum, value) => sum + Number(value.failed), 0)).to.equal(0);
    ids.push(await seed(5));
    const abandoned = launch(true);
    const accepted = await message(abandoned, 'provider-accepted');
    expect(accepted.eventId).to.equal(ids[2]);
    const oldClaim = await db('billing_usage_outbox').where({ usage_event_id: ids[2] }).first();
    const exited = new Promise<void>((resolve) => abandoned.once('exit', () => resolve()));
    abandoned.kill('SIGKILL');
    await exited;
    const delay = Math.max(0, new Date(oldClaim.locked_until).getTime() - Date.now()) + 100;
    await new Promise((resolve) => setTimeout(resolve, delay));
    expect(await message(launch(), 'completed')).to.include({ exported: 1, failed: 0 });
    const rows = await db('billing_usage_outbox').orderBy('id');
    expect(rows.map((row) => row.status)).to.deep.equal(['exported', 'exported', 'exported']);
    expect(rows.map((row) => row.attempts)).to.deep.equal([1, 1, 2]);

    let reconciled = false;
    for (let attempt = 0; attempt < 18; attempt++) {
      const events = await provider.v1.usage.search({ transactionIds: ids });
      const aggregates = await provider.v1.usage.list({ customer_ids: [customerId],
        billable_metrics: [{ id: metricId }], starting_on: started,
        ending_before: ended, window_size: 'NONE' });
      const counted = events.filter((event) => !event.is_duplicate);
      const expected = ids.every((id, index) => counted.some((event) => event.transaction_id === id &&
        event.customer_id === `metronome_acceptance:${account}` &&
        Number(event.properties?.credits) === [3, 4, 5][index] &&
        event.matched_customer?.id === customerId));
      const total = aggregates.data.filter((row) => row.billable_metric_id === metricId && row.customer_id === customerId)
        .reduce((sum, row) => sum + Number(row.value ?? 0), 0);
      if (attempt === 0 || attempt === 17) {
        console.info('Metronome reconciliation observation', {
          attempt,
          eventsFound: events.length,
          nonDuplicateEvents: counted.length,
          identitiesMatch: ids.every((id) => counted.some((event) => event.transaction_id === id)),
          customersMatch: counted.every((event) => event.matched_customer?.id === customerId),
          metricMatches: counted.filter((event) => event.matched_billable_metrics?.some((metric) => metric.id === metricId)).length,
          credits: counted.map((event) => Number(event.properties?.credits)),
          aggregateRows: aggregates.data.length,
          total
        });
      }
      if (expected && counted.length === 3 && total === 12) { reconciled = true; break; }
      if (total > 12) throw new Error('External usage exceeded the three logical committed events.');
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    expect(reconciled, 'External events, customer, properties and aggregate must all be observed').to.equal(true);
  });
});
