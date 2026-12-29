import { expect } from 'chai';
import sinon from 'sinon';
import { HttpError } from '../../../../../src/http/errors.js';
import { AccountDeletionRecoveryService } from '../../../../../src/modules/accounts/application/AccountDeletionRecoveryService.js';
import { AccountDeletionProviderService } from '../../../../../src/modules/accounts/application/AccountDeletionProviderService.js';
import type { AccountDeletionClaim, AccountDeletionRepository } from '../../../../../src/modules/accounts/domain/AccountDeletionRepository.js';
import type { AccountDeletionProgressRepository } from '../../../../../src/modules/accounts/domain/AccountDeletionProgressRepository.js';
import type { AccountDeletionStepRepository } from '../../../../../src/modules/accounts/domain/AccountDeletionStepRepository.js';
import { LeaseLostError } from '../../../../../src/modules/jobs/domain/WorkLease.js';

describe('AccountDeletionRecoveryService', () => {
  function fixture(stage: AccountDeletionClaim['stage'] = 'provider_cleanup') {
    const claim: AccountDeletionClaim = {
      operationId: 'deletion-1',
      productCode: 'notesx',
      billingAccountId: 1,
      accountGeneration: 2,
      stage,
      lease: { token: 'claim-1', owner: 'worker-1', expiresAt: new Date(Date.now() + 120_000) }
    };

    const operations = {
      accept: sinon.stub(),
      find: sinon.stub(),
      confirmProductDeletion: sinon.stub(),
      readCanceledSubscriptions: sinon.stub(),
      claim: sinon.stub().resolves(claim),
      renew: sinon.stub().resolves(true),
      defer: sinon.stub().resolves(true)
    } satisfies AccountDeletionRepository;

    const progress = {
      snapshot: sinon.stub().resolves('advanced'),
      cleanup: sinon.stub().resolves('advanced')
    } satisfies AccountDeletionProgressRepository;

    const steps = {
      next: sinon.stub().resolves({
        id: 12,
        deletionOperationId: 'deletion-1',
        productCode: 'notesx',
        billingAccountId: 1,
        accountGeneration: 2,
        resourceId: 8,
        provider: 'stripe',
        environment: 'sandbox',
        kind: 'subscription.cancel',
        request: { providerSubscriptionId: 'sub_one', mode: 'immediate' }
      }),
      complete: sinon.stub().resolves(true),
      finishProviderCleanup: sinon.stub().resolves(true),
      requireAttention: sinon.stub().resolves(true)
    } satisfies AccountDeletionStepRepository;

    const providers = sinon.createStubInstance(AccountDeletionProviderService);

    providers.execute.resolves({
      kind: 'canceled',
      provider: 'stripe',
      providerOperationId: 'provider-1',
      providerSubscriptionId: 'sub_one',
      status: 'canceled',
      warningCode: null
    });

    const service = new AccountDeletionRecoveryService(operations, progress, steps, providers,
      { durationMs: 120_000, renewalMs: 30_000 });

    return { service, claim, operations, progress, steps, providers };
  }

  describe('process', () => {
    it('does no work when another owner holds the operation', async () => {
      const f = fixture();

      f.operations.claim.resolves(null);

      expect(await f.service.process('deletion-1')).equal('unclaimed');
      sinon.assert.notCalled(f.providers.execute);
      sinon.assert.notCalled(f.progress.snapshot);
    });

    it('persists only one bounded snapshot batch and releases ownership for continuation', async () => {
      const f = fixture('snapshot_subscriptions');

      expect(await f.service.process('deletion-1')).equal('pending');
      sinon.assert.calledOnceWithExactly(f.progress.snapshot, f.claim);
      sinon.assert.calledOnceWithExactly(f.operations.defer, f.claim, 0, null);
      sinon.assert.notCalled(f.providers.execute);
    });

    it('executes one frozen provider step, persists its outcome and never loops through the account', async () => {
      const f = fixture();

      expect(await f.service.process('deletion-1')).equal('pending');
      sinon.assert.calledOnce(f.providers.execute);
      sinon.assert.calledOnce(f.steps.complete);
      sinon.assert.calledOnce(f.steps.next);
      expect(f.providers.execute.firstCall.args[1]).instanceOf(AbortSignal);
    });

    it('does not dispatch after the deletion lease was lost', async () => {
      const f = fixture();

      f.operations.renew.resolves(false);

      expect(await f.service.process('deletion-1')).equal('lost');
      sinon.assert.notCalled(f.providers.execute);
      sinon.assert.notCalled(f.operations.defer);
    });

    it('never publishes a late provider result after shutdown aborts its owner', async () => {
      const f = fixture();

      f.providers.execute.callsFake(async (_step, signal) => {
        f.service.abort();
        signal!.throwIfAborted();

        throw new Error('unreachable');
      });

      expect(await f.service.process('deletion-1')).equal('lost');
      sinon.assert.notCalled(f.steps.complete);
      sinon.assert.notCalled(f.operations.defer);
    });

    it('retains an uncertain provider result for explicit attention instead of repeating the effect', async () => {
      const f = fixture();

      f.providers.execute.rejects(new HttpError(503, 'Unavailable', 'Provider private detail', 'billing_operation_attention'));

      expect(await f.service.process('deletion-1')).equal('attention');
      sinon.assert.calledOnceWithExactly(f.steps.requireAttention, f.claim, 'billing_operation_attention');
      sinon.assert.notCalled(f.steps.complete);
      sinon.assert.notCalled(f.operations.defer);
    });

    it('defers a transient outcome without persisting exception details or immediately retrying', async () => {
      const f = fixture();

      f.providers.execute.rejects(new Error('private provider response'));

      const [outcome] = await Promise.allSettled([f.service.process('deletion-1')]);

      expect(outcome.status).equal('rejected');
      sinon.assert.calledOnce(f.providers.execute);
      sinon.assert.calledOnceWithExactly(f.operations.defer, f.claim, 30_000, 'account_deletion_dependency_unavailable');
      sinon.assert.notCalled(f.steps.complete);
    });

    it('does not restore pending state after a stale owner loses its final write', async () => {
      const f = fixture();

      f.steps.complete.rejects(new LeaseLostError());

      expect(await f.service.process('deletion-1')).equal('lost');
      sinon.assert.notCalled(f.operations.defer);
    });

    it('advances to local cleanup only when every frozen provider step is complete', async () => {
      const f = fixture();

      f.steps.next.resolves(null);

      expect(await f.service.process('deletion-1')).equal('pending');
      sinon.assert.calledOnceWithExactly(f.steps.finishProviderCleanup, f.claim);
      sinon.assert.notCalled(f.providers.execute);
    });

    it('waits for product confirmation after local cleanup without clearing the account fence', async () => {
      const f = fixture('local_cleanup');

      f.progress.cleanup.resolves('ready');

      expect(await f.service.process('deletion-1')).equal('ready');
      sinon.assert.notCalled(f.operations.defer);
      sinon.assert.notCalled(f.operations.confirmProductDeletion);
    });
  });
});
