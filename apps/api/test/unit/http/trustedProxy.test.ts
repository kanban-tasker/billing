import { expect } from 'chai';
import express from 'express';
import { once } from 'node:events';
import request from 'supertest';
import { configureTrustedProxy } from '../../../src/http/trustedProxy.js';

describe('configureTrustedProxy', () => {
  it('trusts exactly one Azure front-proxy hop in production', async () => {
    const app = express();
    configureTrustedProxy(app, 'production', 0);
    app.get('/probe', (req, res) => {
      res.json({ ip: req.ip, secure: req.secure });
    });

    const response = await request(app)
      .get('/probe')
      .set('X-Forwarded-For', '198.51.100.8, 203.0.113.10')
      .set('X-Forwarded-Proto', 'https');

    expect(response.body).to.deep.equal({
      ip: '203.0.113.10',
      secure: true
    });
  });

  it('uses only the adjacent proxy and its sanitized connection data over HTTP', async () => {
    const api = express();
    configureTrustedProxy(api, 'production', 1);
    api.get('/probe', (req, res) => {
      res.json({ ip: req.ip, secure: req.secure });
    });
    const server = api.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a local TCP port.');
      const edge = express();
      edge.get('/probe', async (_req, res) => {
        // Simulate the TLS terminator replacing headers supplied by the browser.
        const result = await fetch('http://127.0.0.1:' + address.port + '/probe', {
          headers: { 'X-Forwarded-For': '203.0.113.10', 'X-Forwarded-Proto': 'https' }
        });
        res.status(result.status).json(await result.json());
      });
      await request(edge).get('/probe').set('X-Forwarded-For', '198.51.100.8')
        .set('X-Forwarded-Proto', 'http').expect(200, { ip: '203.0.113.10', secure: true });
    } finally {
      server.close();
    }
  });

  it('does not trust a direct public peer even in production', () => {
    const app = express();
    configureTrustedProxy(app, 'production', 0);
    const trustProxy = app.get('trust proxy fn') as (address: string, hop: number) => boolean;

    expect(trustProxy('198.51.100.20', 0)).to.equal(false);
    expect(trustProxy('10.1.2.3', 0)).to.equal(true);
    expect(trustProxy('10.1.2.3', 1)).to.equal(false);
  });

  it('ignores spoofed forwarding headers in ordinary local execution', async () => {
    const app = express();
    configureTrustedProxy(app, 'development', 0);
    app.get('/probe', (req, res) => {
      res.json({ ip: req.ip, secure: req.secure });
    });

    const response = await request(app)
      .get('/probe')
      .set('X-Forwarded-For', '203.0.113.10')
      .set('X-Forwarded-Proto', 'https');

    expect(response.body.ip).not.to.equal('203.0.113.10');
    expect(response.body.secure).to.equal(false);
  });

  it('permits an explicit one-hop proxy during controlled non-production tests', async () => {
    const app = express();
    configureTrustedProxy(app, 'test', 1);
    app.get('/probe', (req, res) => {
      res.json({ ip: req.ip, secure: req.secure });
    });

    const response = await request(app)
      .get('/probe')
      .set('X-Forwarded-For', '203.0.113.10')
      .set('X-Forwarded-Proto', 'https');

    expect(response.body).to.deep.equal({
      ip: '203.0.113.10',
      secure: true
    });
  });
});
