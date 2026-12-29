import { expect } from 'chai';
import sinon from 'sinon';
import { BillingActivityBackfillService } from '../../../../../src/modules/billing-activity/application/BillingActivityBackfillService.js';

describe('BillingActivityBackfillService', () => {
  describe('backfillActivity', () => {
    it('records every collected backfill input and reports source counts', async () => {
      const backfill = {
        collect: sinon.stub().resolves({
          checkout_sessions: [{ dedupeKey: 'checkout-session:10', activityType: 'checkout', eventType: 'checkout.created', title: 'Checkout created' }],
          payment_attempts: [{ dedupeKey: 'payment-attempt:30:failed', activityType: 'invoice', eventType: 'payment_attempt.failed', title: 'Unlinked provider payment attempt' }]
        })
      };
      const activity = { record: sinon.stub().resolves({}) };
      const service = new BillingActivityBackfillService(backfill as any, activity as any);

      const result = await service.backfillActivity();

      expect(result.recorded).to.equal(2);
      expect(result.sources.checkout_sessions).to.equal(1);
      expect(result.sources.payment_attempts).to.equal(1);
      expect(activity.record.firstCall.firstArg).to.include({
        dedupeKey: 'checkout-session:10'
      });
      expect(activity.record.secondCall.firstArg).to.include({
        dedupeKey: 'payment-attempt:30:failed'
      });
    });
  });
});
