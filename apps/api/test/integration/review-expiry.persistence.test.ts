import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import sinon from 'sinon';
import { ReviewAccessDao } from '../../src/modules/review-access/infrastructure/persistence/ReviewAccessDao.js';
import { UsageDao } from '../../src/modules/usage/infrastructure/persistence/UsageDao.js';
import { up as usageMigration } from '../../src/db/migrations/20260515000100_usage_credits_and_metronome.js';
import { JobDao } from '../../src/modules/jobs/infrastructure/persistence/JobDao.js';

const url = process.env.INTEGRITY_DATABASE_URL;

for (const client of ['sqlite', 'pg'] as const) {
  const suite = client === 'pg' && !url ? describe.skip : describe;
  suite(`ReviewAccessExpiry ${client}`, function () {
    this.timeout(15_000);
    let a: Knex;
    let b: Knex;
    let admin: Knex | undefined;
    let schema: string;
    let first: ReviewAccessDao;
    let second: ReviewAccessDao;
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
      await a.schema.createTable('billing_jobs', (table) => {
        table.increments('id');
        table.string('job_id').unique();
        table.string('queue_name');
        table.string('job_type');
        table.text('payload_json');
        table.string('status');
        table.integer('attempts');
        table.integer('max_attempts');
        table.timestamp('run_after');
        table.timestamp('locked_at');
        table.string('locked_by');
        table.timestamp('completed_at');
        table.text('last_error');
        table.timestamp('created_at');
        table.timestamp('updated_at');
      });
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
      await a.schema.createTable('billing_plan_access_grants', (table) => {
        table.string('reason_code');
        table.timestamp('starts_at');
        table.increments('id');
        table.integer('billing_account_id');
        table.string('product_code');
        table.string('status');
        table.integer('version');
        table.timestamp('expires_at');
        table.timestamp('updated_at');
      });
      await usageMigration(a);
      await a('billing_accounts').insert({ id: 1, product_code: 'test' });
      await a('billing_plan_access_grants').insert({
        id: 1,
        billing_account_id: 1,
        product_code: 'test',
        status: 'active',
        version: 1,
        expires_at: new Date(Date.now() + 60_000)
      });
      await new UsageDao(a).grantCredits({
        productCode: 'test',
        billingAccountId: 1,
        meterCode: 'credits',
        grantType: 'purchased_topup',
        amount: 100,
        sourceProvider: 'admin',
        sourceType: 'plan_access_grant',
        sourceId: '1'
      });
      await a('billing_plan_access_grants')
        .where({ id: 1 })
        .update({ expires_at: new Date(Date.now() - 1000) });
      first = new ReviewAccessDao(a);
      second = new ReviewAccessDao(b);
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

    it('atomically expires access, revokes credits, and retains one recovery job across competing sweeps', async () => {
      const results = await Promise.all([
        first.expireDuePlanAccessGrants(new Date()),
        second.expireDuePlanAccessGrants(new Date())
      ]);
      expect(results.flat()).to.have.length(1);
      expect((await a('billing_plan_access_grants').first()).status).to.equal('expired');
      expect((await a('billing_credit_grants').first()).status).to.equal('revoked');
      expect(await a('billing_jobs')).to.have.length(1);
      expect((await a('billing_jobs').first()).job_type).to.equal('review-access.finalize-expiry');
      expect(await second.expireDuePlanAccessGrants(new Date())).to.have.length(0);
    });

    it('rolls back expiry and revocation if durable recovery cannot be saved', async () => {
      sinon.stub(JobDao.prototype, 'enqueue').rejects(new Error('Injected enqueue failure'));
      expect((await Promise.allSettled([first.expireDuePlanAccessGrants(new Date())]))[0]?.status).to.equal('rejected');
      expect((await a('billing_plan_access_grants').first()).status).to.equal('active');
      expect((await a('billing_credit_grants').first()).status).to.equal('active');
      expect(Number((await a('billing_credit_grants').first()).remaining_amount)).to.equal(100);
      sinon.restore();
      expect(await second.expireDuePlanAccessGrants(new Date())).to.have.length(1);
      expect(await a('billing_jobs')).to.have.length(1);
    });
  });
}
