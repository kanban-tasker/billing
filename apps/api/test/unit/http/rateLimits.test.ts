import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { createAuthenticatedLimiter, createIpLimiter } from '../../../src/http/rateLimits.js';
import type { ServiceRequest } from '../../../src/modules/service-auth/infrastructure/http/AuthenticatedRequests.js';
describe('rateLimits', () => {
  function app() {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as ServiceRequest).serviceIdentity = { productCode: 'audit', clientId: 'service', issuer: 'local', scopes: [] }; next(); });
    app.use(createIpLimiter(50));
    app.use(createAuthenticatedLimiter({ service: 40, account: 2, catalog: 1 }, async () => 'owner', async () => 'checkout-owner'));
    app.get('/plans', (_req, res) => res.json({ ok: true }));
    app.post('/read', (_req, res) => res.json({ ok: true }));
    return app;
  }
  it('counts one account permit per request and isolates accounts and catalog', async () => {
    const server = app();
    await request(server).post('/read').send({accountId: 'A'}).expect(200);
    await request(server).post('/read').send({accountId: 'A'}).expect(200);
    const limited = await request(server).post('/read').send({accountId: 'A'}).expect(429);
    expect(Number(limited.headers['retry-after'])).to.be.greaterThan(0);
    expect(limited.body.code).to.equal('billing_rate_limited');
    await request(server).post('/read').send({accountId: 'B'}).expect(200);
    await request(server).get('/plans').expect(200);
    await request(server).get('/plans').expect(429);
    await request(server).post('/read').send({accountId: 'B'}).expect(200);
  });
  it('resolves accountless finalization to the stored account and rejects a supplied mismatch', async () => {
    const server = express(); server.use(express.json());
    server.use((req, _res, next) => { (req as ServiceRequest).serviceIdentity = { productCode: 'audit', clientId: 'service', issuer: 'local', scopes: [] }; next(); });
    const router = express.Router();
    router.use(createAuthenticatedLimiter({ service: 40, account: 2, catalog: 1 }, async () => undefined,
      async (product, provider, session) => { expect(product).to.equal('audit'); expect(provider).to.equal('stripe'); return session === 'other' ? 'B' : 'A'; }));
    router.post('/checkout-session/finalize', (_req, res) => res.sendStatus(200)); server.use('/internal', router);
    const route = '/internal/checkout-session/finalize', input = { provider: 'stripe', providerSessionId: 'owned' };
    await request(server).post(route).send({ ...input, accountId: 'spoofed' }).expect(400);
    await request(server).post(route).send(input).expect(200);
    await request(server).post(route).send(input).expect(200);
    await request(server).post(route).send(input).expect(429);
    await request(server).post(route).send({ ...input, providerSessionId: 'other' }).expect(200);
  });
  it('provider notification routes have independent budgets', async () => {
    const server = express();
    for(const provider of ['stripe', 'paypal']) server.post('/'+provider, createIpLimiter(1), (_req,res)=>res.sendStatus(200));
    await request(server).post('/stripe').expect(200);
    await request(server).post('/stripe').expect(429);
    await request(server).post('/paypal').expect(200);
  });
});
