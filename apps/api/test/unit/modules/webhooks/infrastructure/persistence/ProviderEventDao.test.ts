import { expect } from 'chai';
import knex, { type Knex } from 'knex';
import { fileURLToPath } from 'node:url';
import { ProviderEventDao } from '../../../../../../src/modules/webhooks/infrastructure/persistence/ProviderEventDao.js';
import { HttpError } from '../../../../../../src/http/errors.js';

describe('ProviderEventDao', () => {
  let db: Knex;
  beforeEach(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true,
      migrations: { directory: fileURLToPath(new URL('../../../../../../src/db/migrations', import.meta.url)), loadExtensions: ['.ts'] } });
    await db.migrate.latest();
  });
  afterEach(async () => { await db.destroy(); });
  describe('processing state', () => {
    it('creates a durable recovery dispatch from an administrator checkpoint failure without financial writes', async () => {
      const dao = new ProviderEventDao(db);
      const id = await dao.create({ provider: 'google_play', providerEventId: 'checkpoint-fixture', eventType: 'test', payload: {} });
      const initial = await dao.claim(id, 'webhook', false); await dao.finish(initial!, 'processed');
      const claimed = await dao.claim(id, 'admin', true);
      expect(await dao.finish(claimed!, 'failed', undefined,
        new HttpError(503, 'Unavailable', 'Controlled checkpoint', 'acceptance_recovery_checkpoint'), { terminal: false })).to.equal(true);
      const row = await dao.findById(id);
      expect(row?.processing_status).to.equal('failed'); expect(Boolean(row?.recovery_enabled)).to.equal(true);
      const dispatches = await db('billing_jobs').where({ job_type: 'provider-events.recover', status: 'queued' });
      expect(dispatches.some(dispatch => JSON.parse(dispatch.payload_json).providerEventRowId === id
        && dispatch.job_id.startsWith(`provider-recovery:${id}:${claimed!.cycle}:`))).to.equal(true);
      expect(await db('billing_purchases')).to.have.length(0);
      expect(await db('billing_credit_grants')).to.have.length(0);
    });
    it('does not treat ambiguous legacy Apple environments as verified sandbox events', async () => {
      await db('billing_provider_events').insert({ provider: 'apple', provider_event_id: 'legacy-apple', provider_environment: null,
        event_type: 'TEST', payload_json: '{}', processing_status: 'received' });
      const dao = new ProviderEventDao(db);
      expect(await dao.find('apple', 'legacy-apple', 'sandbox')).to.equal(undefined);
      expect(await dao.find('apple', 'legacy-apple', 'production')).to.equal(undefined);
      const [result] = await Promise.allSettled([dao.create({ provider: 'apple', providerEnvironment: 'sandbox',
        providerEventId: 'legacy-apple', eventType: 'TEST', payload: {} })]);
      expect(result?.status).to.equal('rejected');
      expect(await db('billing_provider_events')).to.have.length(1);
      expect((await dao.find('apple', 'legacy-apple'))?.provider_environment).to.equal(null);
      expect(await db('billing_jobs')).to.have.length(0);
    });
    it('clears failure metadata on a successful explicit retry', async () => {
      const dao = new ProviderEventDao(db);
      const id = await dao.create({ provider: 'stripe', providerEventId: 'evt', eventType: 'test', payload: {} });
      const first = await dao.claim(id, 'webhook', false);
      expect(await dao.finish(first!, 'failed', undefined, new Error('temporary failure'))).to.equal(true);
      const retry = await dao.claim(id, 'admin', true);
      expect(await dao.finish(retry!, 'processed')).to.equal(true);
      const row = await dao.findById(id);
      expect(row?.processing_status).to.equal('processed'); expect(row?.error_message).to.equal(null);
      expect(await dao.listAttempts(id)).to.have.length(2);
    });
    it('defers contention without consuming the processing attempt budget', async () => {
      const dao = new ProviderEventDao(db);
      const id = await dao.create({ provider: 'google_play', providerEventId: 'evt', eventType: 'test', payload: {} });
      const claim = await dao.claim(id, 'job', false);
      expect(await dao.finish(claim!, 'deferred')).to.equal(true);
      const row = await dao.findById(id);
      expect(row?.processing_status).to.equal('received'); expect(row?.recovery_attempts).to.equal(0);
      expect(row?.error_message).to.equal(null); expect(row?.locked_until).to.equal(null);
    });
    it('sweeps SQLite receipts using the same database clock representation', async () => {
      const dao = new ProviderEventDao(db);
      await dao.create({ provider: 'stripe', providerEventId: 'due', eventType: 'test', payload: {} });
      expect(await dao.recoverDue(['stripe'], 100)).to.equal(1);
    });
    it('retains terminal failures for operator replay without automatic recovery', async () => {
      const dao = new ProviderEventDao(db);
      const id = await dao.create({ provider: 'google_play', providerEventId: 'terminal', eventType: 'test', payload: {} });
      const claim = await dao.claim(id, 'recovery', false);
      await dao.finish(claim!, 'failed', undefined, new Error('permanent'), { terminal: true });
      expect(await dao.claim(id, 'recovery', false)).to.equal(undefined);
      expect(await dao.recoverDue(['google_play'], 100)).to.equal(0);
      expect(await dao.claim(id, 'admin', true)).not.to.equal(undefined);
    });
    it('reissues a completed dispatch while preserving exhausted dispatches for operators', async () => {
      const dao = new ProviderEventDao(db);
      const id = await dao.create({ provider: 'stripe', providerEventId: 'dispatch', eventType: 'test', payload: {} });
      await db('billing_jobs').update({ status: 'completed' });
      await dao.recoverDue(['stripe'], 100);
      expect(await db('billing_jobs')).to.have.length(2);
      await db('billing_jobs').where({ status: 'queued' }).update({ status: 'failed' });
      await dao.recoverDue(['stripe'], 100);
      expect((await dao.findById(id))?.processing_status).to.equal('failed');
      expect(await dao.claim(id, 'recovery', false)).to.equal(undefined);
    });
    it('atomically creates one event and durable recovery job for duplicate ingress', async () => {
      const dao = new ProviderEventDao(db);
      const input = { provider: 'stripe', providerEventId: 'evt', eventType: 'test', payload: {} };
      const first = await dao.create(input); expect(await dao.create(input)).to.equal(first);
      expect(await db('billing_provider_events')).to.have.length(1);
      expect(await db('billing_jobs').where({ job_type: 'provider-events.recover' })).to.have.length(1);
    });
  });
});
