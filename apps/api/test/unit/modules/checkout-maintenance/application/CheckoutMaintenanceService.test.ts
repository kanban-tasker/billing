import { expect } from 'chai';
import sinon from 'sinon';
import { CheckoutMaintenanceService } from '../../../../../src/modules/checkout-maintenance/application/CheckoutMaintenanceService.js';

describe('CheckoutMaintenanceService', () => {
  describe('list', () => {
    it('delegates checkout-session filters to the repository', async () => {
      const sessions = { list: sinon.stub().resolves([{ status: 'expired' }]) };
      const service = new CheckoutMaintenanceService(sessions as any);

      const result = await service.list({ status: 'expired', productCode: 'example_notes' });

      expect(result).to.deep.equal([{ status: 'expired' }]);
      expect(sessions.list.calledOnceWith({ status: 'expired', productCode: 'example_notes' })).to.equal(true);
    });
  });

  describe('markExpiredCandidates', () => {
    it('uses the supplied clock instant when marking stale sessions', async () => {
      const now = new Date('2026-05-13T00:00:00.000Z');
      const sessions = { markExpiredCandidates: sinon.stub().resolves(2) };
      const service = new CheckoutMaintenanceService(sessions as any);

      const result = await service.markExpiredCandidates(now);

      expect(result).to.equal(2);
      expect(sessions.markExpiredCandidates.calledOnceWith(now)).to.equal(true);
    });
  });
});
