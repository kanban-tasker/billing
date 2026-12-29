import { expect } from 'chai';
import sinon from 'sinon';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AzureMigrationProcess } from '../../../src/hosting/AzureMigrationProcess.js';

describe('AzureMigrationProcess', () => {
  describe('closeDatabase', () => {
    it('awaits destruction before reporting database cleanup complete', async () => {
      let release: () => void = () => undefined;
      const destroy = sinon.stub().returns(new Promise<void>(resolve => { release = resolve; }));
      const log = sinon.stub(console, 'log');
      try {
        const closing = new AzureMigrationProcess().closeDatabase({ destroy });
        await Promise.resolve();
        expect(log.called).to.equal(false);
        release();
        await closing;
        expect(destroy.calledOnce).to.equal(true);
        expect(log.firstCall.args).to.deep.equal(['{"event":"private-billing-migration-database-closed"}']);
      } finally { log.restore(); }
    });

    it('rejects expired or invalid original deadlines before starting cleanup', async () => {
      for (const expiry of ['invalid', new Date(Date.now() - 1).toISOString()]) {
        const destroy = sinon.stub().resolves();
        const [result] = await Promise.allSettled([new AzureMigrationProcess(expiry).closeDatabase({ destroy })]);
        expect(result.status).to.equal('rejected');
        expect(destroy.called).to.equal(false);
      }
    });

    it('preserves destruction failures without emitting a cleanup-success record', async () => {
      const failure = new Error('private cleanup detail');
      const log = sinon.stub(console, 'log');
      try {
        const [result] = await Promise.allSettled([new AzureMigrationProcess().closeDatabase({ destroy: sinon.stub().rejects(failure) })]);
        expect(result.status).to.equal('rejected');
        if (result.status === 'rejected') expect(result.reason).to.equal(failure);
        expect(log.called).to.equal(false);
      } finally { log.restore(); }
    });
  });

  describe('finish', () => {
    for (const mode of ['flush-rejected', 'flush-pending'] as const) {
      it(`fails completion when the final record is ${mode}`, function () {
        // Give the 5s child watchdog time to report after a cold TS loader start.
        this.timeout(6000);
        const fixture = fileURLToPath(new URL('../../fixtures/azureMigrationProcessChild.ts', import.meta.url));
        const child = spawnSync(process.execPath, ['--import', 'tsx', fixture, mode], { encoding: 'utf8', timeout: 5000 });
        expect(child.error).to.equal(undefined);
        expect(child.status).to.equal(1);
        expect(child.stdout).to.include('private-billing-migration-database-closed');
        expect(child.stdout).not.to.include('"outcome":"success"');
        expect(child.stderr).not.to.include('private flush detail');
      });
    }
    for (const mode of ['success', 'rejected', 'pending', 'skipped'] as const) {
      it(`terminates with the correct status after ${mode} cleanup despite a referenced handle`, () => {
        const fixture = fileURLToPath(new URL('../../fixtures/azureMigrationProcessChild.ts', import.meta.url));
        const child = spawnSync(process.execPath, ['--import', 'tsx', fixture, mode], { encoding: 'utf8', timeout: 5000 });
        expect(child.error).to.equal(undefined);
        expect(child.status).to.equal(mode === 'success' ? 0 : 1);
        expect(child.stdout.includes('private-billing-migration-database-closed')).to.equal(mode === 'success');
        expect(child.stdout).not.to.include('private fixture credential');
        expect(child.stderr).not.to.include('private fixture credential');
        const output = mode === 'success' ? child.stdout : child.stderr;
        expect(output).to.include(`"outcome":"${mode === 'success' ? 'success' : 'failed'}"`);
        if (mode === 'success') {
          expect(output.indexOf('fixture-database-destroyed')).to.be.lessThan(output.indexOf('private-billing-migration-database-closed'));
          expect(output.indexOf('private-billing-migration-database-closed')).to.be.lessThan(output.indexOf('private-billing-migration-process-complete'));
        }
      });
    }
  });
});
