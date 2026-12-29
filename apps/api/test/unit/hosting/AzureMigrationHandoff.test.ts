import { expect } from 'chai';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sinon from 'sinon';
import { AzureMigrationHandoff } from '../../../src/hosting/AzureMigrationHandoff.js';

describe('AzureMigrationHandoff', () => {
  let root: string;
  const operationId = 'a'.repeat(32);
  const image = `fixture.azurecr.io/billing-api@sha256:${'b'.repeat(64)}`;
  const binding = () => ({ operationId, image, expiresAt: new Date(Date.now() + 60_000).toISOString() });

  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'billing-handoff-test-')); });
  afterEach(async () => { sinon.restore(); await rm(root, { recursive: true, force: true }); });

  describe('ready', () => {
    it('publishes readiness once and rejects an expired, mutable or invalid identity', async () => {
      const data = binding();
      const handoff = new AzureMigrationHandoff(data, root);
      await handoff.ready();
      expect((await Promise.allSettled([handoff.ready()]))[0]?.status).to.equal('rejected');
      for (const invalid of [{ ...data, operationId: '../x' }, { ...data, image: 'fixture:latest' },
        { ...data, expiresAt: 'invalid' }, { ...data, expiresAt: new Date(0).toISOString() },
        { ...data, expiresAt: new Date(Date.now() + 1_801_000).toISOString() }]) {
        expect(() => new AzureMigrationHandoff(invalid, root)).to.throw();
      }
    });
  });

  describe('authorize', () => {
    it('requires readiness and binds authorization to the same operation, image and deadline', async () => {
      const data = binding();
      const handoff = new AzureMigrationHandoff(data, root);
      expect((await Promise.allSettled([handoff.authorize()]))[0]?.status).to.equal('rejected');
      await handoff.ready();
      for (const wrong of [{ ...data, operationId: 'c'.repeat(32) },
        { ...data, image: `fixture.azurecr.io/billing-api@sha256:${'d'.repeat(64)}` }, { ...data, expiresAt: new Date(Date.now() + 40_000).toISOString() }]) {
        const other = new AzureMigrationHandoff(wrong, root);
        expect((await Promise.allSettled([other.authorize()]))[0]?.status).to.equal('rejected');
      }
      await handoff.authorize();
      await handoff.waitForAuthorization();
      expect((await Promise.allSettled([handoff.authorize()]))[0]?.status).to.equal('rejected');
    });
  });

  describe('verifyReady', () => {
    it('checks the exact ready binding without creating an authorization', async () => {
      const data = binding();
      const handoff = new AzureMigrationHandoff(data, root);
      expect((await Promise.allSettled([handoff.verifyReady()]))[0]?.status).to.equal('rejected');
      await handoff.ready();
      await handoff.verifyReady();
      expect(await readdir(join(root, `billing-migration-${operationId}`))).to.deep.equal(['ready.json']);
    });
  });

  describe('waitForAuthorization', () => {
    it('cannot proceed from readiness alone or a foreign authorization record', async () => {
      const data = binding();
      const handoff = new AzureMigrationHandoff(data, root);
      await handoff.ready();
      await writeFile(join(root, `billing-migration-${operationId}`, 'authorized.json'), '{}');
      expect((await Promise.allSettled([handoff.waitForAuthorization()]))[0]?.status).to.equal('rejected');
    });

    it('times out without authorization and rejects a grant after its deadline', async () => {
      const data = binding();
      const handoff = new AzureMigrationHandoff(data, root);
      await handoff.ready();
      sinon.stub(Date, 'now').returns(Date.parse(data.expiresAt));
      expect((await Promise.allSettled([handoff.waitForAuthorization(), handoff.authorize()]))
        .every(result => result.status === 'rejected')).to.equal(true);
    });
  });
});
