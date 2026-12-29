import { expect } from 'chai';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import sinon from 'sinon';
import { BuildIdentity } from '../../../src/hosting/BuildIdentity.js';

describe('BuildIdentity', () => {
  describe('constructor', () => {
    let directory: string;
    beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'billing-build-test-')); });
    afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

    it('reads only the image file once, ignoring environment changes and later file changes', () => {
      const path = join(directory, 'release.json');
      const releaseId = '1234567890abcdef1234567890abcdef';
      writeFileSync(path, JSON.stringify({ releaseId }));
      const environment = sinon.stub(process, 'env').value({ ...process.env, RELEASE_ID: '0'.repeat(32) });
      try {
        const identity = new BuildIdentity(pathToFileURL(path));
        writeFileSync(path, JSON.stringify({ releaseId: '0'.repeat(32) }));
        expect(identity.releaseId).to.equal(releaseId);
      } finally {
        environment.restore();
      }
    });

    it('returns no identity for missing or invalid metadata without breaking local startup', () => {
      const path = join(directory, 'release.json');
      expect(new BuildIdentity(pathToFileURL(path)).releaseId).to.equal(null);
      for (const text of ['not-json', 'null', '{}', '{"releaseId":"unknown"}', '{"releaseId":123}']) {
        writeFileSync(path, text);
        expect(new BuildIdentity(pathToFileURL(path)).releaseId).to.equal(null);
      }
    });
  });
});
