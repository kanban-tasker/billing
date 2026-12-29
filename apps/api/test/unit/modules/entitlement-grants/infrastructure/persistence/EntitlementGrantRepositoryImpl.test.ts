import { expect } from 'chai';
import sinon from 'sinon';
import { EntitlementGrantDao } from '../../../../../../src/modules/entitlement-grants/infrastructure/persistence/EntitlementGrantDao.js';
import { EntitlementGrantRepositoryImpl } from '../../../../../../src/modules/entitlement-grants/infrastructure/persistence/EntitlementGrantRepositoryImpl.js';

describe('EntitlementGrantRepositoryImpl', () => {
  describe('listForExternalAccount', () => {
    const now = new Date('2026-10-26T04:00:00Z');
    const row = {
      id: 7, product_code: 'example_notes', feature_key: 'max_boards', value_type: 'number',
      value_json: '12', created_at: now, updated_at: now
    };

    it('delegates exactly once and preserves the existing entitlement-grant DTO mapping', async () => {
      const dao = sinon.createStubInstance(EntitlementGrantDao);
      dao.listForExternalAccount.resolves([row]);
      const repository = new EntitlementGrantRepositoryImpl(dao);

      const result = await repository.listForExternalAccount('example_notes', 'external-1');

      expect(dao.listForExternalAccount.calledOnceWithExactly('example_notes', 'external-1')).to.equal(true);
      expect(dao.listForAccount.called).to.equal(false);
      expect(result).to.deep.equal([{
        id: 7, productCode: 'example_notes', planCode: 'account_grant', featureKey: 'max_boards',
        value: { type: 'number', value: 12 }, createdAt: now.toISOString(), updatedAt: now.toISOString()
      }]);
    });

    it('does not cache prior results or swallow a later DAO failure', async () => {
      const dao = sinon.createStubInstance(EntitlementGrantDao);
      const failure = new Error('Synthetic database unavailable');
      dao.listForExternalAccount.onFirstCall().resolves([row]);
      dao.listForExternalAccount.onSecondCall().resolves([]);
      dao.listForExternalAccount.onThirdCall().rejects(failure);
      const repository = new EntitlementGrantRepositoryImpl(dao);

      expect(await repository.listForExternalAccount('example_notes', 'external-1')).to.have.length(1);
      expect(await repository.listForExternalAccount('example_notes', 'external-1')).to.deep.equal([]);
      expect((await Promise.allSettled([repository.listForExternalAccount('example_notes', 'external-1')]))[0])
        .to.deep.equal({ status: 'rejected', reason: failure });
      expect(dao.listForExternalAccount.callCount).to.equal(3);
    });
  });
});
