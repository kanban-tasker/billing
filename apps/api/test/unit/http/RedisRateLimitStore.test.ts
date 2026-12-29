import { expect } from 'chai';
import sinon from 'sinon';
import { RedisRateLimitStore } from '../../../src/http/limiting/RedisRateLimitStore.js';

describe('RedisRateLimitStore', () => {
  describe('increment', () => {
    it('bounds and hashes sensitive partitions while isolating budgets', async () => {
      const evaluate = sinon.stub().resolves([1, 60000]);
      const store = new RedisRateLimitStore({ evaluate }, 'test', 'account');
      await store.increment('private-account@example.com');
      expect(evaluate.firstCall.args[1]).to.match(/^test:account:[a-f0-9]{64}$/);
      expect(evaluate.firstCall.args[1]).not.to.contain('private');
      expect(evaluate.firstCall.args[2]).to.deep.equal(['60000']);
    });

    it('rejects malformed responses without accepting a request', async () => {
      for (const response of [null, [1], [-1, 100], [1, -1], ['invalid', 10]]) {
        const evaluate = sinon.stub().resolves(response);
        const store = new RedisRateLimitStore({ evaluate }, 'test', 'account');
        expect((await Promise.allSettled([store.increment('a')]))[0]?.status).to.equal('rejected');
      }
    });
  });
});
