import { expect } from 'chai';
import sinon from 'sinon';
import { SubscriptionRepositoryImpl } from '../../../../../../src/modules/subscriptions/infrastructure/persistence/SubscriptionRepositoryImpl.js';

describe('SubscriptionRepositoryImpl', () => {
  it('does not persist an activation event when no enabled subscriber matches', async () => {
    const lifecycleResult = {
      status: 'active',
      subscriptionEntitled: true,
      stale: false,
      activated: true,
      activationEventId: null
    };
    const dao = {
      applyLifecycleTransition: sinon.stub().resolves(lifecycleResult)
    };
    const productEventDao = {
      insertEventWithDeliveriesInTransaction: sinon.stub().rejects(new Error('must not be called'))
    };
    const repository = new SubscriptionRepositoryImpl(
      dao as any,
      productEventDao as any,
      {
        enabled: true,
        delivery: { batchSize: 20, maxAttempts: 8, retryBackoffMs: 10_000 },
        subscribers: []
      }
    );

    const result = await repository.applyLifecycleTransition({
      sourceTransactionId: 'apple-transaction-1',
      subscription: {
        provider: 'apple',
        providerSubscriptionId: 'apple-original-1',
        billingAccountId: 1,
        productCode: 'example_notes',
        planCode: 'personal_monthly',
        status: 'active',
        cancelAtPeriodEnd: false
      },
      activationEvent: {
        productCode: 'example_notes',
        billingAccountId: 1,
        eventType: 'subscription.activated',
        idempotencyKey: 'subscription.activated:apple:apple-transaction-1',
        source: {
          provider: 'apple',
          resourceType: 'subscription_transaction',
          resourceId: 'apple-transaction-1'
        },
        payload: { originalSubscriptionId: 'apple-original-1' }
      }
    });

    expect(result).to.equal(lifecycleResult);
    expect(dao.applyLifecycleTransition.calledOnce).to.equal(true);
    expect(dao.applyLifecycleTransition.firstCall.args[1]).to.equal(undefined);
    expect(productEventDao.insertEventWithDeliveriesInTransaction.notCalled).to.equal(true);
  });
});
