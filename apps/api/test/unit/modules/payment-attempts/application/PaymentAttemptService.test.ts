import { expect } from 'chai';
import sinon from 'sinon';
import { PaymentAttemptService } from '../../../../../src/modules/payment-attempts/application/PaymentAttemptService.js';

describe('PaymentAttemptService', () => {
  describe('list', () => {
    it('delegates filters to the payment-attempt repository', async () => {
      const attempts = {
        list: sinon.stub().resolves([{ status: 'failed' }]),
        upsert: sinon.stub()
      };
      const service = new PaymentAttemptService(attempts as any);

      const result = await service.list({ status: 'failed', productCode: 'example_notes' });

      expect(result).to.deep.equal([{ status: 'failed' }]);
      expect(attempts.list.calledOnceWith({ status: 'failed', productCode: 'example_notes' })).to.equal(true);
    });
  });

  describe('upsert', () => {
    it('delegates payment-attempt persistence to the repository', async () => {
      const input = {
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        provider: 'stripe' as const,
        providerInvoiceId: 'in_1',
        providerPaymentIntentId: 'pi_1',
        status: 'failed',
        amount: 999,
        currency: 'usd'
      };
      const attempts = {
        list: sinon.stub(),
        upsert: sinon.stub().resolves({ id: 1, ...input })
      };
      const service = new PaymentAttemptService(attempts as any);

      const result = await service.upsert(input as any);

      expect(result).to.deep.equal({ id: 1, ...input });
      expect(attempts.upsert.calledOnceWith(input)).to.equal(true);
    });
  });
});
