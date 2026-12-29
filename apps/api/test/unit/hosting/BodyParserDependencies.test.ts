import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect } from 'chai';

const execute = promisify(execFile);

describe('Body parser dependency compatibility', () => {
  it('survives compressed trailing bytes and subsequently parses ordinary JSON', async function () {
    this.timeout(15_000);
    // A separate process must survive without an uncaughtException handler.
    // The payload shape follows GHSA-27r3-jxmh-p828's upstream gzip regression.
    const script = String.raw`
      import assert from 'node:assert/strict';
      import { once } from 'node:events';
      import { request } from 'node:http';
      import { gzipSync } from 'node:zlib';
      import express from 'express';
      const application = express();
      application.use(express.json());
      application.post('/fixture', (req, res) => res.json(req.body));
      application.use((error, req, res, next) => {
        void error; void req; void next;
        res.sendStatus(400);
      });
      const server = application.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.equal(address.address, '127.0.0.1');
      async function send(body, encoding) {
        return new Promise((resolve, reject) => {
          const headers = { 'content-type': 'application/json', 'content-length': body.length };
          if (encoding) headers['content-encoding'] = encoding;
          const client = request({
            hostname: '127.0.0.1', port: address.port, path: '/fixture',
            method: 'POST', headers, agent: false
          }, response => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('error', reject);
            response.on('end', () => resolve({
              status: response.statusCode, body: Buffer.concat(chunks).toString('utf8')
            }));
          });
          client.setTimeout(2000, () => client.destroy(new Error('Synthetic request timed out')));
          client.on('error', reject);
          client.end(body);
        });
      }
      try {
        const json = Buffer.from(JSON.stringify({ fixture: true }));
        const compressedWithTail = Buffer.concat([
          gzipSync(json), Buffer.from([0]), Buffer.alloc(100 * 1024, 0x58)
        ]);
        const malformed = await send(compressedWithTail, 'gzip');
        assert.ok(malformed.status === 200 || malformed.status === 400);
        const healthy = await send(json);
        assert.equal(healthy.status, 200);
        assert.deepEqual(JSON.parse(healthy.body), { fixture: true });
        console.log('compressed-tail-survived');
      } finally {
        server.closeAllConnections();
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    `;
    const result = await execute(process.execPath, ['--input-type=module', '-e', script], {
      cwd: new URL('../../../../../', import.meta.url), timeout: 10_000, maxBuffer: 8192
    });
    expect(result.stdout.trim()).to.equal('compressed-tail-survived');
    expect(result.stderr).to.equal('');
  });
});
