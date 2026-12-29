import { expect } from 'chai';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableFaultConsumption } from '../../../../../src/modules/acceptance/infrastructure/DurableFaultConsumption.js';

describe('DurableFaultConsumption', () => {
  let directory: string;
  const id = 'b765c904-945e-4f03-93a3-e2e876fffd11';
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'billing-fault-unit-')); });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });
  describe('tryConsume', () => {
    it('allows one concurrent consumer and stays consumed after adapter recreation', async () => {
      const first = new DurableFaultConsumption(join(directory, 'records')); await first.prepare();
      const results = await Promise.all(Array.from({ length: 12 }, () => first.tryConsume(id, 'throttle')));
      expect(results.filter(Boolean)).to.have.length(1);
      expect(await new DurableFaultConsumption(join(directory, 'records')).tryConsume(id, 'throttle')).to.equal(false);
      const record = JSON.parse(await readFile(join(directory, 'records', `${id}-throttle.json`), 'utf8'));
      expect(Object.keys(record).sort()).to.deep.equal(['consumedAt', 'phase']);
    });
    it('does not swallow storage failure or allow path traversal', async () => {
      const store = new DurableFaultConsumption(join(directory, 'missing'));
      const failures = await Promise.allSettled([store.tryConsume(id, 'pause'), store.tryConsume('../outside', 'pause')]);
      expect(failures.map(result => result.status)).to.deep.equal(['rejected', 'rejected']);
    });
  });
  describe('wasConsumed', () => {
    for (const contents of ['', '{', '{"phase":"pause","consumedAt":"2026-09-20T00:00:00Z"}', '{"phase":"defer","consumedAt":"invalid"}']) {
      it(`rejects an incomplete record without rearming it: ${JSON.stringify(contents)}`, async () => {
        await writeFile(join(directory, `${id}-defer.json`), contents);
        const store = new DurableFaultConsumption(directory);
        const [result] = await Promise.allSettled([store.wasConsumed(id, 'defer')]);
        expect(result?.status).to.equal('rejected');
        expect(await store.tryConsume(id, 'defer')).to.equal(false);
      });
    }
    it('tracks defer and pause separately across restart', async () => {
      const store = new DurableFaultConsumption(directory);
      expect(await store.wasConsumed(id, 'defer')).to.equal(false);
      await store.tryConsume(id, 'defer');
      const restarted = new DurableFaultConsumption(directory);
      expect(await restarted.wasConsumed(id, 'defer')).to.equal(true);
      expect(await restarted.tryConsume(id, 'pause')).to.equal(true);
    });
  });
});
