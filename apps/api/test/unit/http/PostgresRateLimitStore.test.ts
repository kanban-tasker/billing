import { expect } from 'chai';
import sinon from 'sinon';
import type { Options } from 'express-rate-limit';
import { PostgresRateLimitDao } from '../../../src/http/limiting/PostgresRateLimitDao.js';
import { PostgresRateLimitStore } from '../../../src/http/limiting/PostgresRateLimitStore.js';

describe('PostgresRateLimitStore', () => {
  describe('increment', () => {
    it('hashes partitions, isolates budgets and maps the selected window', async () => {
      const dao = sinon.createStubInstance(PostgresRateLimitDao);
      dao.increment.resolves({ totalHits: 3, remainingMs: 1000 });
      const store = new PostgresRateLimitStore(dao, 'namespace', 'account');
      store.init({ windowMs: 5000 } as Options);
      const result = await store.increment('private-account@example.com');
      expect(dao.increment.calledOnceWithExactly('account', sinon.match(/^[a-f0-9]{64}$/), 5000)).to.equal(true);
      expect(result.totalHits).to.equal(3);
      expect(result.resetTime!.getTime()).to.be.within(Date.now() + 900, Date.now() + 1100);
      expect(store.prefix).to.equal('namespace:account:');
      expect(store.localKeys).to.equal(false);
    });
  });

  describe('decrement', () => {
    it('passes the same hashed partition to the DAO', async () => {
      const dao = sinon.createStubInstance(PostgresRateLimitDao);
      dao.decrement.resolves();
      await new PostgresRateLimitStore(dao, 'namespace', 'account').decrement('a');
      expect(dao.decrement.calledOnceWithExactly('account', sinon.match(/^[a-f0-9]{64}$/))).to.equal(true);
    });
  });

  describe('resetKey', () => {
    it('resets only the requested partition and budget', async () => {
      const dao = sinon.createStubInstance(PostgresRateLimitDao);
      dao.resetKey.resolves();
      await new PostgresRateLimitStore(dao, 'namespace', 'catalog').resetKey('a');
      expect(dao.resetKey.calledOnceWithExactly('catalog', sinon.match(/^[a-f0-9]{64}$/))).to.equal(true);
    });
  });
});
