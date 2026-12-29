import { expect } from 'chai';
import sinon from 'sinon';
import { ProviderOperationService } from '../../../../../src/modules/providers/application/ProviderOperationService.js';
import type {
  ClaimedProviderOperation,
  ProviderOperationExecutionContext,
  ProviderOperationInput
} from '../../../../../src/modules/providers/domain/ProviderOperationRepository.js';

const input: ProviderOperationInput = {
  productCode: 'test',
  billingAccountId: 1,
  accountGeneration: 1,
  provider: 'stripe',
  environment: 'test',
  kind: 'checkout.create',
  scope: 'checkout',
  identity: 'intent',
  fingerprint: 'request',
  request: {},
  replayWindowMs: 60000
};

function fixture() {
  const operation: ClaimedProviderOperation = {
    id: 'operation',
    input,
    providerKey: 'stable-provider-key',
    result: null,
    claim: { token: 'attempt', owner: 'owner', expiresAt: new Date(Date.now() + 120000) }
  };
  const repository = {
    find: sinon.stub().resolves(operation),
    acquire: sinon.stub().resolves({ status: 'claimed', operation }),
    renew: sinon.stub().resolves(true),
    succeed: sinon.stub().resolves(true),
    uncertain: sinon.stub().resolves(true)
  };
  const execution: ProviderOperationExecutionContext = { run: async (_operation, work) => work() };
  const service = new ProviderOperationService(repository, execution, { durationMs: 120000, renewalMs: 30000 });
  return { operation, repository, service };
}

async function rejected(work: Promise<unknown>): Promise<Error> {
  try {
    await work;
  } catch (error) {
    return error as Error;
  }
  throw new Error('Expected operation rejection.');
}

describe('ProviderOperationService', () => {
  describe('execute', () => {
    it('returns a persisted successful result without calling the provider again', async () => {
      const { operation, repository, service } = fixture();
      repository.acquire.resolves({ status: 'succeeded', operation: { ...operation, result: 'existing' } });
      const perform = sinon.stub().resolves('new');
      expect(await service.execute(input, perform, String)).to.equal('existing');
      sinon.assert.notCalled(perform);
      sinon.assert.notCalled(repository.renew);
    });

    it('does not call the provider after ownership has expired', async () => {
      const { repository, service } = fixture();
      repository.renew.resolves(false);
      const perform = sinon.stub().resolves('new');
      expect((await rejected(service.execute(input, perform, String))).name).to.equal('LeaseLostError');
      sinon.assert.notCalled(perform);
      sinon.assert.notCalled(repository.succeed);
    });

    it('records a lost response as uncertain and never automatically repeats the external call', async () => {
      const { operation, repository, service } = fixture();
      const failure = new Error('Response lost');
      const perform = sinon.stub().rejects(failure);
      expect(await rejected(service.execute(input, perform, String))).to.equal(failure);
      sinon.assert.calledOnce(perform);
      sinon.assert.calledWithExactly(repository.uncertain, operation);
      sinon.assert.notCalled(repository.succeed);
    });

    it('rejects stale completion even when the remote request succeeded', async () => {
      const { repository, service } = fixture();
      repository.succeed.resolves(false);
      expect((await rejected(service.execute(input, async () => 'remote-result', String))).name).to.equal(
        'LeaseLostError'
      );
      sinon.assert.calledOnce(repository.uncertain);
    });

    for (const status of ['busy', 'conflict', 'attention', 'unavailable']) {
      it(`rejects ${status} before external work`, async () => {
        const { repository, service } = fixture();
        repository.acquire.resolves({ status });
        const perform = sinon.stub();
        await rejected(service.execute(input, perform, String));
        sinon.assert.notCalled(perform);
        sinon.assert.notCalled(repository.uncertain);
      });
    }
  });
});
