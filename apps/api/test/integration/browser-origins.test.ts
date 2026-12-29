import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { configService } from '../../src/config.js';

describe('Billing browser origins', () => {
  it('rejects an unlisted origin before serving a route without reporting a server failure', async () => {
    const app = createApp();
    const origin = 'https://unlisted.example.invalid';
    const denied = await request(app).options('/live')
      .set('Origin', origin).set('Access-Control-Request-Method', 'GET').expect(403);
    assert.equal(denied.headers['access-control-allow-origin'], undefined);
    assert.equal(denied.text.includes(origin), false);
    await request(app).get('/live').set('Origin', origin).expect(403);
    await request(app).get('/live').expect(200);
  });

  it('still permits credentialed preflights from a configured browser', async () => {
    const origin = configService.getStringArray('http.corsOrigins')[0];
    assert.ok(origin);
    const allowed = await request(createApp()).options('/live')
      .set('Origin', origin).set('Access-Control-Request-Method', 'GET').expect(204);
    assert.equal(allowed.headers['access-control-allow-origin'], origin);
    assert.equal(allowed.headers['access-control-allow-credentials'], 'true');
  });
});
