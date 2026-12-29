import { expect } from 'chai';
import sinon from 'sinon';
import { RuntimeDatabaseDao } from '../../../src/hosting/RuntimeDatabaseDao.js';
import { RuntimeReadiness } from '../../../src/hosting/RuntimeReadiness.js';
import { drainState } from '../../../src/hosting/DrainState.js';

describe('RuntimeReadiness', () => {
  afterEach(() => {
    drainState.draining = false;
    sinon.restore();
  });
  describe('check', () => {
    it('coalesces probes and becomes unready immediately on drain', async () => {
      const database = sinon.createStubInstance(RuntimeDatabaseDao);
      database.probe.resolves();
      const readiness = new RuntimeReadiness(database);
      expect(await Promise.all([readiness.check(), readiness.check()])).to.deep.equal([true, true]);
      expect(database.probe.calledOnce).to.equal(true);
      drainState.draining = true;
      expect(await readiness.check()).to.equal(false);
      // Dependency health is distinct from serving eligibility while draining.
      expect(readiness.snapshot()).to.include({ draining: true, dependencyReady: true });
    });
    it('does not expose database failures as ready', async () => {
      const database = sinon.createStubInstance(RuntimeDatabaseDao);
      database.probe.rejects(new Error('connection unavailable'));
      expect(await new RuntimeReadiness(database).check()).to.equal(false);
    });
    it('rejects selected limiter dependency failures even when financial persistence is healthy', async () => {
      const database = sinon.createStubInstance(RuntimeDatabaseDao);
      database.probe.resolves();
      const limiter = { start: sinon.stub(), store: sinon.stub(), shutdown: sinon.stub(), cleanup: sinon.stub(),
        probe: sinon.stub().rejects(new Error('selected limiter unavailable')) };
      expect(await new RuntimeReadiness(database, limiter).check()).to.equal(false);
      expect(limiter.probe.calledOnce).to.equal(true);
    });
  });
});
