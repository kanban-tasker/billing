import type {
  ProviderOperation,
  ProviderOperationInput
} from '../../../../../src/modules/providers/domain/ProviderOperationRepository.js';
import { expect } from 'chai';
import sinon from 'sinon';
import { SubscriptionActionService } from '../../../../../src/modules/subscription-actions/application/SubscriptionActionService.js';

const admin = { subject: 'admin-1', email: 'admin@example.com', roles: ['Billing.Admin'] };

describe('SubscriptionActionService', () => {
  function createService(overrides: Partial<Record<string, any>> = {}) {
    const providers = { getProvider: sinon.stub().returns(overrides.provider ?? {}) };
    const timeline = { append: sinon.stub().resolves({}) };
    const audit = { record: sinon.stub().resolves({}) };
    const operations = {
      execute: async (
        input: ProviderOperationInput,
        perform: (operation: ProviderOperation, signal: AbortSignal) => Promise<unknown>
      ) =>
        perform(
          { id: 'operation', input, providerKey: 'persisted-action-key', result: null },
          new AbortController().signal
        )
    };
    const service = new SubscriptionActionService(
      overrides.subscriptions ?? {},
      overrides.mappings ?? {},
      providers as any,
      timeline as any,
      audit as any,
      { findById: sinon.stub().resolves({ lifecycle_generation: 1 }) } as any,
      operations as any,
      { stripe: 'test', paypal: 'sandbox' },
      {
        example_notes: [
          'https://app.example.test/account',
          'https://app.example.test/cancel',
          'https://app.test/success',
          'https://app.test/cancel'
        ]
      }
    );
    return { service, providers, timeline, audit };
  }

  describe('cancelAtPeriodEnd', () => {
    it('cancels subscriptions at period end through the provider adapter', async () => {
      const subscriptions = {
        findById: sinon.stub().resolves({
          id: 7,
          billingAccountId: 11,
          productCode: 'example_notes',
          planCode: 'pro_monthly',
          provider: 'stripe',
          providerSubscriptionId: 'sub_test',
          status: 'active',
          cancelAtPeriodEnd: false,
          externalAccountId: 'user-2'
        })
      };
      const provider = {
        cancelSubscription: sinon.stub().resolves({
          provider: 'stripe',
          providerSubscriptionId: 'sub_test',
          status: 'active',
          cancelAtPeriodEnd: true
        })
      };
      const ctx = createService({ subscriptions, mappings: { findActiveMapping: sinon.stub() }, provider });

      const result = await ctx.service.cancelAtPeriodEnd({ subscriptionId: 7, admin });

      expect(result.cancelAtPeriodEnd).to.equal(true);
      expect(provider.cancelSubscription.firstCall.args[0]).to.include({
        providerSubscriptionId: 'sub_test',
        mode: 'period_end'
      });
      expect(ctx.timeline.append.calledOnce).to.equal(true);
      expect(ctx.audit.record.calledOnce).to.equal(true);
    });

    it('rejects Google Play subscriptions before resolving a provider adapter', async () => {
      const subscriptions = {
        findById: sinon.stub().resolves({
          id: 7,
          provider: 'google_play',
          providerSubscriptionId: 'google-play-token-hash',
          status: 'active',
          cancelAtPeriodEnd: false
        })
      };
      const ctx = createService({ subscriptions, mappings: { findActiveMapping: sinon.stub() } });

      try {
        await ctx.service.cancelAtPeriodEnd({ subscriptionId: 7, admin });
        expect.fail('Expected external-management rejection.');
      } catch (error) {
        expect(error).to.include({ status: 400 });
        expect(error).to.have.property('detail').that.includes('managed through Google Play');
      }

      expect(ctx.providers.getProvider.notCalled).to.equal(true);
      expect(ctx.timeline.append.notCalled).to.equal(true);
      expect(ctx.audit.record.notCalled).to.equal(true);
    });
  });

  describe('resume', () => {
    it('resumes subscriptions through the provider adapter', async () => {
      const subscriptions = {
        findById: sinon.stub().resolves({
          id: 8,
          billingAccountId: 12,
          productCode: 'example_notes',
          planCode: 'pro_monthly',
          provider: 'stripe',
          providerSubscriptionId: 'sub_paused',
          status: 'paused',
          externalAccountId: 'user-3'
        })
      };
      const provider = {
        resumeSubscription: sinon.stub().resolves({
          provider: 'stripe',
          providerSubscriptionId: 'sub_paused',
          status: 'active'
        })
      };
      const ctx = createService({ subscriptions, mappings: { findActiveMapping: sinon.stub() }, provider });

      const result = await ctx.service.resume({ subscriptionId: 8, admin });

      expect(result.status).to.equal('active');
      expect(
        provider.resumeSubscription.calledWith({
          providerSubscriptionId: 'sub_paused',
          idempotencyKey: 'persisted-action-key'
        })
      ).to.equal(true);
      expect(ctx.timeline.append.calledOnce).to.equal(true);
      expect(ctx.audit.record.calledOnce).to.equal(true);
    });

    it('rejects App Store subscriptions before resolving a provider adapter', async () => {
      const subscriptions = {
        findById: sinon.stub().resolves({
          id: 8,
          provider: 'apple',
          providerSubscriptionId: '2000000000000000',
          status: 'paused'
        })
      };
      const ctx = createService({ subscriptions, mappings: { findActiveMapping: sinon.stub() } });

      try {
        await ctx.service.resume({ subscriptionId: 8, admin });
        expect.fail('Expected external-management rejection.');
      } catch (error) {
        expect(error).to.include({ status: 400 });
        expect(error).to.have.property('detail').that.includes('managed through Apple');
      }

      expect(ctx.providers.getProvider.notCalled).to.equal(true);
    });
  });

  describe('changePlan', () => {
    it('changes subscription plans using the active provider mapping', async () => {
      const subscriptions = {
        findById: sinon.stub().resolves({
          id: 9,
          billingAccountId: 13,
          productCode: 'example_notes',
          planCode: 'pro_monthly',
          provider: 'paypal',
          providerSubscriptionId: 'SUB-1',
          status: 'active',
          externalAccountId: 'user-4'
        })
      };
      const mappings = {
        findActiveMapping: sinon.stub().resolves({
          providerPriceId: 'P-SUPER',
          priceVariantCode: 'promo_2026',
          currency: 'usd'
        })
      };
      const provider = {
        changeSubscriptionPlan: sinon.stub().resolves({
          provider: 'paypal',
          providerSubscriptionId: 'SUB-1',
          status: 'approval_required',
          approvalUrl: 'https://paypal.test/approve-change'
        })
      };
      const ctx = createService({ subscriptions, mappings, provider });

      const result = await ctx.service.changePlan({
        subscriptionId: 9,
        planCode: 'super_monthly',
        priceVariantCode: 'promo_2026',
        currency: 'usd',
        returnUrl: 'https://app.test/success',
        cancelUrl: 'https://app.test/cancel',
        admin
      });

      expect(
        mappings.findActiveMapping.calledWith('example_notes', 'super_monthly', 'paypal', 'promo_2026', 'usd')
      ).to.equal(true);
      expect(provider.changeSubscriptionPlan.firstCall.args[0]).to.include({
        providerSubscriptionId: 'SUB-1',
        providerPriceId: 'P-SUPER',
        idempotencyKey: 'persisted-action-key'
      });
      expect(result.approvalUrl).to.equal('https://paypal.test/approve-change');
      expect(ctx.timeline.append.calledOnce).to.equal(true);
      expect(ctx.audit.record.calledOnce).to.equal(true);
    });

    it('rejects Google Play plan changes before looking up a provider mapping', async () => {
      const subscriptions = {
        findById: sinon.stub().resolves({
          id: 9,
          provider: 'google_play',
          providerSubscriptionId: 'google-play-token-hash',
          status: 'active'
        })
      };
      const mappings = { findActiveMapping: sinon.stub() };
      const ctx = createService({ subscriptions, mappings });

      try {
        await ctx.service.changePlan({
          subscriptionId: 9,
          planCode: 'personal_monthly',
          returnUrl: 'https://app.test/success',
          cancelUrl: 'https://app.test/cancel',
          admin
        });
        expect.fail('Expected external-management rejection.');
      } catch (error) {
        expect(error).to.include({ status: 400 });
        expect(error).to.have.property('detail').that.includes('managed through Google Play');
      }

      expect(mappings.findActiveMapping.notCalled).to.equal(true);
      expect(ctx.providers.getProvider.notCalled).to.equal(true);
    });
  });
});
