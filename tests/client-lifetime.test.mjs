import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BillingClient } from '../packages/client/dist/index.js';

test('the SDK trims only trailing slashes, even with a long run inside the base path', async () => {
  const prefix = 'https://billing.example.test/' + '/'.repeat(65_536) + 'v1';
  const tokenUrl = 'https://billing.example.test/oauth/token';
  const started = performance.now();
  const client = new BillingClient({
    baseUrl: prefix + '///',
    auth: { provider: 'local', tokenUrl, clientId: 'journal', clientSecret: 'fixture', scope: 'billing.plans.read' },
    fetchImpl: async url => {
      if (url === tokenUrl) return Response.json({ access_token: 'fixture', expires_in: 900 });
      assert.equal(url, prefix + '/internal/plans');
      return Response.json({ productCode: 'journal', plans: [] });
    }
  });
  assert.ok(performance.now() - started < 1000, 'normalizing the path should not retry each internal slash');
  await client.listPlans();
});

for (const [seconds, refreshAfter] of [[900, 840], [30, 27], [2, 1], [1, 0]]) {
  test(`the SDK renews a ${seconds}s local token before expiry`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    const baseUrl = 'https://billing.example.test';
    const tokenUrl = baseUrl + '/oauth/token';
    let issued = 0;
    const client = new BillingClient({
      baseUrl,
      auth: { provider: 'local', tokenUrl, clientId: 'journal', clientSecret: 'fixture', scope: 'billing.plans.read' },
      fetchImpl: async (url, init) => {
        if (url === tokenUrl) return Response.json({ access_token: `fixture-${++issued}`, expires_in: seconds });
        assert.equal(url, baseUrl + '/internal/plans');
        assert.equal(init.headers.authorization, `Bearer fixture-${issued}`);
        return Response.json({ productCode: 'journal', plans: [] });
      }
    });
    await client.listPlans();
    assert.equal(issued, 1);
    if (refreshAfter > 0) {
      t.mock.timers.tick(refreshAfter * 1000 - 1);
      await client.listPlans();
      assert.equal(issued, 1);
      t.mock.timers.tick(1);
    }
    await client.listPlans();
    assert.equal(issued, 2);
    t.mock.timers.tick(seconds * 1000);
    await client.listPlans();
    assert.equal(issued, 3);
  });
}
