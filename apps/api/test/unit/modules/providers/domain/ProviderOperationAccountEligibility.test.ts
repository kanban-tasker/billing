import { expect } from 'chai';
import { providerOperationAccountEligible } from '../../../../../src/modules/providers/domain/ProviderOperationAccountEligibility.js';
import type { ProviderOperationInput } from '../../../../../src/modules/providers/domain/ProviderOperationRepository.js';

describe('ProviderOperationAccountEligibility', () => {
  describe('providerOperationAccountEligible', () => {
    const input: ProviderOperationInput = {
      productCode: 'test',
      billingAccountId: 1,
      accountGeneration: 4,
      provider: 'stripe',
      environment: 'sandbox',
      kind: 'checkout.create',
      scope: 'checkout',
      identity: 'one',
      fingerprint: 'hash',
      request: {},
      replayWindowMs: 0
    };

    const active = { generation: 4, deleted: false, deletionPending: false, deletionOperationId: null };
    const deleting = { generation: 4, deleted: true, deletionPending: true, deletionOperationId: 'deletion-one' };

    it('keeps normal provider work fenced by deletion and account generation', () => {
      expect(providerOperationAccountEligible(input, active)).equal(true);
      expect(providerOperationAccountEligible(input, deleting)).equal(false);
      expect(providerOperationAccountEligible(input, { ...active, generation: 5 })).equal(false);
      expect(providerOperationAccountEligible(input, { ...active, deletionPending: true })).equal(false);
      expect(providerOperationAccountEligible({ ...input, deletionOperationId: 'deletion-one' }, deleting)).equal(false);
    });

    for (const kind of ['account-delete.subscription.cancel', 'account-delete.customer.anonymize'] as const) {
      it(`allows only the matching ${kind} attempt to clean up behind the fence`, () => {
        const cleanup = { ...input, kind, deletionOperationId: 'deletion-one' };

        expect(providerOperationAccountEligible(cleanup, deleting)).equal(true);
        expect(providerOperationAccountEligible(cleanup, active)).equal(false);
        expect(providerOperationAccountEligible(cleanup, { ...deleting, generation: 5 })).equal(false);
        expect(providerOperationAccountEligible(cleanup, { ...deleting, deletionOperationId: 'newer-deletion' })).equal(false);
        expect(providerOperationAccountEligible(cleanup, { ...deleting, deletionPending: false })).equal(false);
        expect(providerOperationAccountEligible({ ...input, kind }, deleting)).equal(false);
      });
    }
  });
});
