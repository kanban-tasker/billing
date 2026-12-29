import { expect } from 'chai';
import sinon from 'sinon';
import { PurchaseService } from '../../../../../src/modules/purchases/application/PurchaseService.js';

describe('PurchaseService', () => {
  describe('listRecent', () => {
    it('delegates filters to the purchase repository', async () => {
      const purchases = { listRecent: sinon.stub().resolves([{ planCode: 'premium_themes_pack' }]) };
      const service = new PurchaseService(purchases as any);

      const result = await service.listRecent({ status: 'completed', productCode: 'example_notes' });

      expect(result).to.deep.equal([{ planCode: 'premium_themes_pack' }]);
      expect(purchases.listRecent.calledOnceWith({ status: 'completed', productCode: 'example_notes' })).to.equal(true);
    });
  });
});
