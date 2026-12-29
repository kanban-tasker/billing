import { expect } from 'chai';
import { RateLimitStoreUnavailable, type RateLimitFailureReason } from '../../../src/http/limiting/RateLimitCounter.js';

describe('RateLimitStoreUnavailable', () => {
  describe('reason', () => {
    it('defaults existing callers to store and normalizes invalid input without coercion', () => {
      expect(new RateLimitStoreUnavailable().reason).to.equal('store');
      const unsafe = { toString() { throw new Error('private coercion'); } };
      expect(new RateLimitStoreUnavailable(unsafe as unknown as RateLimitFailureReason).reason).to.equal('unknown');
      expect(new RateLimitStoreUnavailable('private secret' as RateLimitFailureReason).reason).to.equal('unknown');
    });

    it('keeps the error reason immutable and does not serialize it as a public error field', () => {
      const error = new RateLimitStoreUnavailable('deadline');
      expect(() => Reflect.set(error, 'reason', 'connection')).not.to.throw();
      expect(error.reason).to.equal('deadline');
      expect(JSON.stringify(error)).not.to.contain('deadline');
    });
  });

  describe('reasonOf', () => {
    it('reads only private owned state rather than a spoofed property or accessor', () => {
      const error = new RateLimitStoreUnavailable('acquisition');
      Object.defineProperty(error, 'reason', { get() { throw new Error('private reason getter'); } });
      expect(RateLimitStoreUnavailable.reasonOf(error)).to.equal('acquisition');
      const proxy = new Proxy(error, { get() { throw new Error('private proxy getter'); } });
      expect(RateLimitStoreUnavailable.reasonOf(proxy)).to.equal('unknown');
    });
  });
});
