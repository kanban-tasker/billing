import { expect } from 'chai';
import sinon from 'sinon';
import { AccountService } from '../../../../../src/modules/accounts/application/AccountService.js';

describe('AccountService', () => {
  describe('listRecent', () => {
    it('delegates filters to the account repository', async () => {
      const accounts = { listRecent: sinon.stub().resolves([{ externalAccountId: 'user-1' }]) };
      const service = new AccountService(accounts as any);

      const result = await service.listRecent({ productCode: 'example_notes', search: 'user' });

      expect(result).to.deep.equal([{ externalAccountId: 'user-1' }]);
      expect(accounts.listRecent.calledOnceWith({ productCode: 'example_notes', search: 'user' })).to.equal(true);
    });
  });
});
