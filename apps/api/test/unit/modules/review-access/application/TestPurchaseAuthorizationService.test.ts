import { expect } from 'chai';
import sinon from 'sinon';
import { HttpError } from '../../../../../src/http/errors.js';
import { TestPurchaseAuthorizationService } from '../../../../../src/modules/review-access/application/TestPurchaseAuthorizationService.js';

describe('TestPurchaseAuthorizationService', () => {
  const input = {
    billingAccountId: 42,
    productCode: 'example_notes',
    provider: 'apple' as const,
    providerEnvironment: 'sandbox' as const,
    providerProductId: 'org.example.notes.personal.monthly',
    purchaseKind: 'subscription' as const,
    providerTransactionKey: 'opaque-hash'
  };

  it('never requires an authorization for verified production purchases', async () => {
    const repository = {
      authorizeAndRecordTestPurchase: sinon.stub(),
      finalizeTestPurchaseConsumption: sinon.stub()
    };
    const service = new TestPurchaseAuthorizationService(repository as never, {
      apple: { verificationMode: 'dual', bundleId: 'org.example.notes' },
      testPurchaseAuthorizationMode: 'enforce'
    });

    const result = await service.authorize({ ...input, providerEnvironment: 'production' });

    expect(result.authorized).to.equal(true);
    expect(result.consumptionId).to.equal(null);
    expect(repository.authorizeAndRecordTestPurchase.called).to.equal(false);
  });

  it('fails closed with a safe domain code for an unauthorized sandbox purchase', async () => {
    const repository = {
      authorizeAndRecordTestPurchase: sinon.stub().resolves({
        authorized: false,
        authorizationId: null,
        consumptionId: null,
        expiresAt: null,
        alreadyConsumed: false
      })
    };
    const service = new TestPurchaseAuthorizationService(repository as never, {
      apple: { verificationMode: 'dual', bundleId: 'org.example.notes' },
      testPurchaseAuthorizationMode: 'enforce'
    });

    try {
      await service.authorize(input);
      expect.fail('Expected the sandbox purchase to be denied.');
    } catch (error) {
      expect(error).to.be.instanceOf(HttpError);
      expect((error as HttpError).status).to.equal(403);
      expect((error as HttpError).code).to.equal('test_purchase_not_authorized');
    }
  });

  it('records but does not block in audit mode', async () => {
    const repository = {
      authorizeAndRecordTestPurchase: sinon.stub().resolves({
        authorized: false,
        authorizationId: null,
        consumptionId: null,
        expiresAt: null,
        alreadyConsumed: false
      })
    };
    const service = new TestPurchaseAuthorizationService(repository as never, {
      apple: { verificationMode: 'dual', bundleId: 'org.example.notes' },
      testPurchaseAuthorizationMode: 'audit'
    });

    const result = await service.authorize(input);

    expect(result.authorized).to.equal(false);
    expect(repository.authorizeAndRecordTestPurchase.calledOnce).to.equal(true);
  });

  it('finalizes an authorized sandbox consumption with the exact fulfillment reference', async () => {
    const repository = {
      authorizeAndRecordTestPurchase: sinon.stub(),
      finalizeTestPurchaseConsumption: sinon.stub().resolves('linked')
    };
    const service = new TestPurchaseAuthorizationService(repository as never, {
      apple: { verificationMode: 'dual', bundleId: 'org.example.notes' },
      testPurchaseAuthorizationMode: 'enforce'
    });

    await service.finalize({
      authorization: {
        authorized: true,
        authorizationId: 7,
        consumptionId: 9,
        expiresAt: new Date('2026-12-01T00:00:00Z'),
        alreadyConsumed: false
      },
      ...input,
      fulfillment: { kind: 'subscription', internalId: 11, providerResourceId: 'apple-chain-1' }
    });

    expect(repository.finalizeTestPurchaseConsumption.calledOnce).to.equal(true);
    expect(repository.finalizeTestPurchaseConsumption.calledWithMatch({
      consumptionId: 9,
      billingAccountId: 42,
      fulfillment: { kind: 'subscription', internalId: 11, providerResourceId: 'apple-chain-1' }
    })).to.equal(true);
  });

  it('does not finalize production, disabled, or unmatched audit-mode results', async () => {
    const repository = {
      authorizeAndRecordTestPurchase: sinon.stub(),
      finalizeTestPurchaseConsumption: sinon.stub()
    };
    const service = new TestPurchaseAuthorizationService(repository as never, {
      apple: { verificationMode: 'dual', bundleId: 'org.example.notes' },
      testPurchaseAuthorizationMode: 'audit'
    });
    const fulfillment = { kind: 'subscription' as const, internalId: 11, providerResourceId: 'apple-chain-1' };

    await service.finalize({
      authorization: { authorized: true, authorizationId: null, consumptionId: null, expiresAt: null, alreadyConsumed: false },
      ...input,
      providerEnvironment: 'production',
      fulfillment
    });
    await service.finalize({
      authorization: { authorized: false, authorizationId: null, consumptionId: null, expiresAt: null, alreadyConsumed: false },
      ...input,
      fulfillment
    });

    expect(repository.finalizeTestPurchaseConsumption.called).to.equal(false);
  });

  it('maps a conflicting finalization to a safe retryable domain conflict', async () => {
    const repository = {
      authorizeAndRecordTestPurchase: sinon.stub(),
      finalizeTestPurchaseConsumption: sinon.stub().resolves('conflict')
    };
    const service = new TestPurchaseAuthorizationService(repository as never, {
      apple: { verificationMode: 'dual', bundleId: 'org.example.notes' },
      testPurchaseAuthorizationMode: 'enforce'
    });

    try {
      await service.finalize({
        authorization: { authorized: true, authorizationId: 7, consumptionId: 9, expiresAt: null, alreadyConsumed: false },
        ...input,
        fulfillment: { kind: 'subscription', internalId: 11, providerResourceId: 'apple-chain-1' }
      });
      expect.fail('Expected the conflicting finalization to fail.');
    } catch (error) {
      expect(error).to.be.instanceOf(HttpError);
      expect((error as HttpError).status).to.equal(409);
      expect((error as HttpError).code).to.equal('test_purchase_consumption_conflict');
    }
  });
});
