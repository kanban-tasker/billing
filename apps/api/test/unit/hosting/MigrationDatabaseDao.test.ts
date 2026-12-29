import { expect } from 'chai';
import sinon from 'sinon';
import type { Knex } from 'knex';
import { MigrationDatabaseDao } from '../../../src/hosting/MigrationDatabaseDao.js';
import { RuntimeDatabaseDao } from '../../../src/hosting/RuntimeDatabaseDao.js';

describe('MigrationDatabaseDao', () => {
  describe('apply', () => {
    it('applies pending migrations once then requires exact schema compatibility', async () => {
      const latest = sinon.stub().resolves();
      const compatible = sinon.stub(RuntimeDatabaseDao.prototype, 'assertCompatible').resolves();
      try {
        await new MigrationDatabaseDao({ migrate: { latest } } as unknown as Knex).apply();
        expect(latest.calledOnce).to.equal(true);
        expect(compatible.calledOnce).to.equal(true);
        expect(latest.calledBefore(compatible)).to.equal(true);
      } finally {
        compatible.restore();
      }
    });

    it('does not retry a failed migration or treat it as compatibility success', async () => {
      const latest = sinon.stub().rejects(new Error('private migration failure'));
      const compatible = sinon.stub(RuntimeDatabaseDao.prototype, 'assertCompatible').resolves();
      try {
        const [result] = await Promise.allSettled([new MigrationDatabaseDao({ migrate: { latest } } as unknown as Knex).apply()]);
        expect(result?.status).to.equal('rejected');
        expect(latest.calledOnce).to.equal(true);
        expect(compatible.called).to.equal(false);
      } finally {
        compatible.restore();
      }
    });
  });

  describe('preflight', () => {
    function fixture(catalogExists = true, readOnly = 'on') {
      const select = sinon.stub().resolves([]);
      const table = sinon.stub().returns({ select });
      const raw = sinon.stub();
      raw.onCall(0).resolves({ rows: [] });
      raw.onCall(1).resolves({ rows: [{ transaction_read_only: readOnly }] });
      raw.onCall(2).resolves({ rows: [{ relation: catalogExists ? 'knex_migrations' : null }] });
      const transaction = Object.assign(table, { raw });
      const begin = sinon.stub().callsFake(async (run: (trx: Knex.Transaction) => Promise<void>) => {
        await run(transaction as unknown as Knex.Transaction);
      });
      const dao = new MigrationDatabaseDao({ transaction: begin } as unknown as Knex);
      return { dao, begin, table, raw, select };
    }

    it('uses a read-only transaction and only bounded statements/catalog reads', async () => {
      const test = fixture();
      await test.dao.preflight();
      expect(test.begin.firstCall.args[1]).to.deep.equal({ readOnly: true });
      expect(test.raw.getCalls().map(call => call.args[0])).to.deep.equal([
        'SET LOCAL statement_timeout = 5000', 'SHOW transaction_read_only',
        "SELECT to_regclass('knex_migrations') AS relation"
      ]);
      expect(test.table.calledOnceWithExactly('knex_migrations')).to.equal(true);
      expect(test.select.calledOnceWithExactly('name')).to.equal(true);
    });

    it('does not initialize a missing migration catalog', async () => {
      const test = fixture(false);
      await test.dao.preflight();
      expect(test.table.called).to.equal(false);
    });

    it('fails closed if PostgreSQL did not enter read-only mode', async () => {
      const test = fixture(true, 'off');
      expect((await Promise.allSettled([test.dao.preflight()]))[0]?.status).to.equal('rejected');
      expect(test.raw.callCount).to.equal(2);
      expect(test.table.called).to.equal(false);
    });

    it('preserves catalog permission failures without retries or repairs', async () => {
      const test = fixture();
      const failure = Object.assign(new Error('private driver detail'), { code: '42501' });
      test.select.rejects(failure);
      const [result] = await Promise.allSettled([test.dao.preflight()]);
      expect(result?.status).to.equal('rejected');
      if (result?.status === 'rejected') expect(result.reason).to.equal(failure);
      expect(test.begin.callCount).to.equal(1);
      expect(test.select.callCount).to.equal(1);
    });
  });
});
