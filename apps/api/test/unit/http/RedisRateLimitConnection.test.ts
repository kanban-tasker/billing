import { expect } from 'chai';
import sinon from 'sinon';
import { RedisConfigSchema } from '../../../src/config/RedisConfig.js';
import { RedisRateLimitConnection } from '../../../src/http/limiting/RedisRateLimitConnection.js';
import { RateLimitStoreUnavailable } from '../../../src/http/limiting/RateLimitCounter.js';

// The fake transport deliberately ignores cancellation after accepting a command.
// This characterizes the stalled-socket behavior reproduced against paused Redis.
describe('RedisRateLimitConnection', () => {
  afterEach(() => sinon.restore());

  describe('evaluate', () => {
    it('enforces its deadline even when the transport cannot cancel an accepted command', async () => {
      const clock = sinon.useFakeTimers();
      const connection = new RedisRateLimitConnection(RedisConfigSchema.parse({ commandTimeoutMs: 100 }));
      let calls = 0;
      const transport = {
        isReady: true,
        withCommandOptions: () => ({
          eval: () => {
            calls += 1;
            return new Promise(() => undefined);
          }
        })
      };
      Object.defineProperty(connection, 'client', { value: transport });
      const pending = Promise.allSettled([connection.evaluate('return 1', 'test', [])]);
      await clock.tickAsync(101);
      const [result] = await pending;
      expect(result?.status).to.equal('rejected');
      if (result?.status === 'rejected') expect(result.reason).to.be.instanceOf(RateLimitStoreUnavailable);
      expect(calls).to.equal(1);
    });
  });
});
