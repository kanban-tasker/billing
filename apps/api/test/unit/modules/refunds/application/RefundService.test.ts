import type {
  ProviderOperationInput,
  ProviderOperation
} from '../../../../../src/modules/providers/domain/ProviderOperationRepository.js';
import { expect } from 'chai';
import sinon from 'sinon';
import { RefundService } from '../../../../../src/modules/refunds/application/RefundService.js';

const admin = { subject: 'admin-1', email: 'admin@example.com', roles: ['Billing.Admin'] };

describe('RefundService', () => {
  describe('refundPurchase', () => {
    it('requests a full provider refund with a billing-owned idempotency key', async () => {
      const refunds = { list: sinon.stub().resolves([]) };
      const purchases = {
        findById: sinon.stub().resolves({
          id: 5,
          billingAccountId: 10,
          productCode: 'example_notes',
          planCode: 'premium_themes_pack',
          checkoutMode: 'payment',
          status: 'completed',
          amount: 500,
          refundedAmount: 0,
          provider: 'stripe',
          providerPaymentIntentId: 'pi_test',
          providerChargeId: null,
          externalAccountId: 'user-1',
          currency: 'usd'
        }),
        applyLifecycleEvent: sinon.stub().resolves({ id: 5, status: 'refunded' })
      };
      const provider = {
        createRefund: sinon.stub().resolves({
          provider: 'stripe',
          providerRefundId: 're_test',
          status: 'succeeded',
          amount: 500,
          currency: 'usd'
        })
      };
      const providers = { getProvider: sinon.stub().returns(provider) };
      const timeline = { append: sinon.stub().resolves({}) };
      const audit = { record: sinon.stub().resolves({}) };
      const operations = {
        execute: async (
          input: ProviderOperationInput,
          perform: (operation: ProviderOperation, signal: AbortSignal) => Promise<unknown>
        ) =>
          perform(
            { id: 'refund-operation', input, providerKey: 'persisted-refund-key', result: null },
            new AbortController().signal
          )
      };
      const accounts = { findById: sinon.stub().resolves({ id: 10, lifecycle_generation: 1 }) };
      const service = new RefundService(
        refunds as any,
        purchases as any,
        providers as any,
        timeline as any,
        audit as any,
        accounts as any,
        operations as any,
        { stripe: 'test' }
      );

      const result = await service.refundPurchase({ purchaseId: 5, admin });

      expect(result.providerRefundId).to.equal('re_test');
      expect(provider.createRefund.firstCall.args[0]).to.include({
        providerPaymentIntentId: 'pi_test',
        amount: 500,
        idempotencyKey: 'persisted-refund-key'
      });
      expect(purchases.applyLifecycleEvent.firstCall.args[0]).to.include({
        provider: 'stripe',
        providerObjectId: 're_test',
        providerPaymentIntentId: 'pi_test',
        lifecycleType: 'refund',
        eventType: 'admin.refund.created',
        status: 'succeeded',
        amount: 500,
        currency: 'usd'
      });
      expect(timeline.append.calledOnce).to.equal(true);
      expect(audit.record.calledOnce).to.equal(true);
    });
  });
});
