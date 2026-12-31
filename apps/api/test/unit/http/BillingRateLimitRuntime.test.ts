import { expect } from 'chai';
import { MemoryStore } from 'express-rate-limit';
import { BillingApiConfigSchema } from '../../../src/config/schema.js';
import { BillingRateLimitRuntime } from '../../../src/http/limiting/BillingRateLimitRuntime.js';
import { rateLimitConfiguration } from '../../../src/http/limiting/RateLimitConfiguration.js';

describe('BillingRateLimitRuntime', () => {
  describe('configuration', () => {
    it('keeps shared counter policy and quotas identical when only local pool capacity changes', () => {
      const baseline = BillingApiConfigSchema.parse({});
      const candidate = BillingApiConfigSchema.parse({ rateLimits: { postgres: { poolMax: 8 } } });

      expect(candidate.rateLimits.postgres.poolMax).to.equal(8);
      expect(rateLimitConfiguration(candidate)).to.deep.equal(rateLimitConfiguration(baseline));
    });
  });

  describe('store', () => {
    it('retains independent Memory stores without constructing a PostgreSQL dependency', async () => {
      const runtime = new BillingRateLimitRuntime(BillingApiConfigSchema.parse({}),
        { client: 'better-sqlite3', connection: { filename: ':memory:' } });
      const first = runtime.store('account');
      const second = runtime.store('account');
      expect(first).to.be.instanceOf(MemoryStore);
      expect(second).to.be.instanceOf(MemoryStore);
      expect(second).not.to.equal(first);
      await runtime.start();
      await runtime.probe();
      await runtime.cleanup();
      await runtime.shutdown();
    });

    it('rejects unknown budget names before they can grow storage cardinality', async () => {
      const runtime = new BillingRateLimitRuntime(BillingApiConfigSchema.parse({}),
        { client: 'better-sqlite3', connection: { filename: ':memory:' } });
      expect(() => runtime.store('unbounded-user-selected-budget')).to.throw('Unknown Billing rate-limit budget');
      await runtime.shutdown();
    });
  });
});
