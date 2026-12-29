import { expect } from 'chai';
import sinon from 'sinon';
import { UsageService } from '../../../../../src/modules/usage/application/UsageService.js';

describe('UsageService', () => {
  function createSubject(overrides: Partial<Record<string, any>> = {}) {
    const usage = {
      listMeters: sinon.stub().resolves([]),
      available: sinon.stub().resolves(10),
      reserve: sinon.stub().resolves({
        reservationId: 'res_1',
        productCode: 'example_notes',
        accountId: 'user-1',
        meterCode: 'ai_credits',
        featureKey: 'ai.chat',
        reservedQuantity: 3,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        status: 'reserved'
      }),
      commit: sinon.stub().resolves({
        event: {
          id: 'usage_1',
          productCode: 'example_notes',
          billingAccountId: 42,
          externalAccountId: 'user-1',
          meterCode: 'ai_credits',
          featureKey: 'ai.chat',
          quantity: 3,
          source: 'api',
          providerRequestId: null,
          model: null,
          inputTokens: null,
          cachedInputTokens: null,
          cacheWriteTokens: null,
          outputTokens: null,
          pricingPolicyVersion: null,
          idempotencyKey: null,
          metadata: {},
          occurredAt: new Date().toISOString(),
          createdAt: new Date().toISOString()
        },
        remainingQuantity: 7
      }),
      release: sinon.stub().resolves(),
      expireStale: sinon.stub().resolves(0),
      summary: sinon.stub().resolves({}),
      listGrants: sinon.stub().resolves([]),
      listEvents: sinon.stub().resolves([]),
      listOutbox: sinon.stub().resolves([]),
      retryOutbox: sinon.stub().resolves(),
      revokeUnspentBySource: sinon.stub().resolves({
        grantId: '9',
        revokedAmount: 125,
        consumedAmount: 125
      }),
      grantCredits: sinon.stub().callsFake(async (input: any) => ({
        id: 9,
        productCode: input.productCode,
        billingAccountId: input.billingAccountId,
        externalAccountId: 'user-1',
        meterCode: input.meterCode,
        grantType: input.grantType,
        sourceProvider: input.sourceProvider,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        originalAmount: input.amount,
        remainingAmount: input.amount,
        periodStart: input.periodStart ?? null,
        periodEnd: input.periodEnd ?? null,
        expiresAt: input.expiresAt ?? null,
        status: 'active',
        metadata: input.metadata ?? {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }))
    };
    const accounts = {
      findRow: sinon.stub().resolves({ id: 42, external_account_id: 'user-1' })
    };
    const entitlements = {
      list: sinon.stub().resolves([{ featureKey: 'usage.ai_credits.monthly', value: { type: 'number', value: 100 } }])
    };
    const activity = { record: sinon.stub().resolves({}) };
    const timeline = { append: sinon.stub().resolves({}) };
    const options = {
      enabled: true,
      defaultMeter: 'ai_credits',
      reservationTtlSeconds: 300,
      metronomeIngestBatchSize: 500,
      metronomeFlushIntervalMs: 5000,
          retryBackoffMs: 5000
    };
    const subject = new UsageService(
      overrides.usage ?? usage,
      overrides.accounts ?? accounts,
      overrides.entitlements ?? entitlements,
      overrides.activity ?? activity,
      overrides.timeline ?? timeline,
      overrides.options ?? options
    );
    return { subject, usage, accounts, entitlements, activity, timeline };
  }

  describe('quote', () => {
    it('uses an explicit quantity as the authoritative estimate', async () => {
      const ctx = createSubject();

      const result = await ctx.subject.quote('example_notes', {
        accountId: 'user-1',
        meterCode: 'ai_credits',
        featureKey: 'ai.chat',
        quantity: 2,
        estimatedInputTokens: 12_000
      });

      expect(result).to.include({
        productCode: 'example_notes',
        accountId: 'user-1',
        meterCode: 'ai_credits',
        featureKey: 'ai.chat',
        estimatedQuantity: 2,
        availableQuantity: 10,
        allowed: true
      });
    });

    it('falls back to token-based estimation only when quantity is omitted', async () => {
      const ctx = createSubject();

      const result = await ctx.subject.quote('example_notes', {
        accountId: 'user-1',
        meterCode: 'ai_credits',
        featureKey: 'ai.chat',
        estimatedInputTokens: 12_000
      });

      expect(result.estimatedQuantity).to.equal(3);
    });
  });

  describe('reserve', () => {
    it('identifies a missing-account rejection before any reservation is accepted', async () => {
      const ctx = createSubject();

      ctx.accounts.findRow.resolves(undefined);

      try {
        await ctx.subject.reserve('example_notes', {
          accountId: 'user-1',
          meterCode: 'ai_credits',
          featureKey: 'ai.chat',
          quantity: 3,
          idempotencyKey: 'rejected-request'
        });
        expect.fail('A missing account must not reserve');
      } catch (error) {
        expect(error).to.include({ status: 409, code: 'usage_account_no_credits' });
      }

      expect(ctx.usage.reserve.called).to.equal(false);
    });

    it('creates a durable reservation for an existing billing account', async () => {
      const ctx = createSubject();

      await ctx.subject.reserve('example_notes', {
        accountId: 'user-1',
        meterCode: 'ai_credits',
        featureKey: 'ai.chat',
        quantity: 3,
        idempotencyKey: 'request-1'
      });

      expect(ctx.usage.reserve.calledWithMatch({
        productCode: 'example_notes',
        billingAccountId: 42,
        externalAccountId: 'user-1',
        meterCode: 'ai_credits',
        quantity: 3
      })).to.equal(true);
    });
  });

  describe('commit', () => {
    it('commits a reservation and records billing activity', async () => {
      const ctx = createSubject();

      const result = await ctx.subject.commit({ reservationId: 'res_1', actualQuantity: 3 });

      expect(result).to.include({ usageEventId: 'usage_1', committedQuantity: 3, remainingQuantity: 7 });
      expect(ctx.activity.record.calledWithMatch({ activityType: 'usage', eventType: 'usage.committed' })).to.equal(true);
    });
  });

  describe('grantSubscriptionCredits', () => {
    it('reads amount and rollover together once per subscription without caching across periods', async () => {
      const list = sinon.stub();
      list.onFirstCall().resolves([
        { featureKey: 'usage.ai_credits.monthly', value: { value: 250 } },
        { featureKey: 'usage.ai_credits.rollover', value: { value: true } }
      ]);
      list.onSecondCall().resolves([{ featureKey: 'ai_credits_monthly', value: { value: 125 } }]);
      const { subject } = createSubject({ entitlements: { list } });
      const purchase = { productCode: 'example_notes', planCode: 'monthly', billingAccountId: 42,
        provider: 'apple', providerSubscriptionId: 'original', providerEnvironment: 'sandbox' };
      const firstEnd = new Date('2026-05-01T00:00:00Z');
      const nextEnd = new Date('2026-06-01T00:00:00Z');

      expect(await subject.prepareSubscriptionCredits({ ...purchase, periodEnd: firstEnd }))
        .to.include({ amount: 250, expiresAt: null, usePeriodEndAsExpiry: false });
      sinon.assert.calledOnceWithExactly(list, 'example_notes', 'monthly');
      expect(await subject.prepareSubscriptionCredits({ ...purchase, periodEnd: nextEnd }))
        .to.include({ amount: 125, expiresAt: nextEnd, usePeriodEndAsExpiry: true });
      sinon.assert.calledTwice(list);
    });

    it('creates a non-expiring versioned grant when the Personal plan enables rollover', async () => {
      const entitlements = {
        list: sinon.stub().resolves([
          { featureKey: 'usage.ai_credits.monthly', value: { type: 'number', value: 250 } },
          { featureKey: 'usage.ai_credits.rollover', value: { type: 'boolean', value: true } }
        ])
      };
      const ctx = createSubject({ entitlements });
      const periodEnd = new Date('2026-06-01T00:00:00.000Z');

      await ctx.subject.grantSubscriptionCredits({
        productCode: 'example_notes',
        planCode: 'personal_monthly',
        billingAccountId: 42,
        provider: 'apple',
        providerEnvironment: 'sandbox',
        providerSubscriptionId: 'original_1',
        periodStart: new Date('2026-05-01T00:00:00.000Z'),
        periodEnd
      });

      expect(ctx.usage.grantCredits.calledWithMatch({
        amount: 250,
        expiresAt: null,
        usePeriodEndAsExpiry: false,
        metadata: {
          includedCreditRollover: true,
          includedCreditRolloverPolicyVersion: 1
        }
      })).to.equal(true);
    });

    it('grants monthly credits only when the plan has usage entitlements', async () => {
      const ctx = createSubject();

      await ctx.subject.grantSubscriptionCredits({
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        billingAccountId: 42,
        provider: 'stripe',
        providerEnvironment: 'default',
        providerSubscriptionId: 'sub_1'
      });

      expect(ctx.usage.grantCredits.calledWithMatch({
        productCode: 'example_notes',
        billingAccountId: 42,
        meterCode: 'ai_credits',
        grantType: 'monthly_subscription',
        amount: 100
      })).to.equal(true);
      expect(ctx.timeline.append.calledOnce).to.equal(true);
    });

    it('does not grant credits for subscriptions without usage entitlements', async () => {
      const entitlements = {
        list: sinon.stub().resolves([{ featureKey: 'workspace_access', value: { type: 'boolean', value: true } }])
      };
      const ctx = createSubject({ entitlements });

      await ctx.subject.grantSubscriptionCredits({
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        billingAccountId: 42,
        provider: 'stripe',
        providerEnvironment: 'default',
        providerSubscriptionId: 'sub_1'
      });

      expect(ctx.usage.grantCredits.called).to.equal(false);
      expect(ctx.timeline.append.called).to.equal(false);
    });

    it('keys monthly credits by subscription period', async () => {
      const ctx = createSubject();
      const firstPeriodStart = new Date('2026-05-01T00:00:00.000Z');
      const secondPeriodStart = new Date('2026-06-01T00:00:00.000Z');

      await ctx.subject.grantSubscriptionCredits({
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        billingAccountId: 42,
        provider: 'stripe',
        providerEnvironment: 'default',
        providerSubscriptionId: 'sub_1',
        periodStart: firstPeriodStart
      });
      await ctx.subject.grantSubscriptionCredits({
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        billingAccountId: 42,
        provider: 'stripe',
        providerEnvironment: 'default',
        providerSubscriptionId: 'sub_1',
        periodStart: secondPeriodStart
      });

      expect(ctx.usage.grantCredits.firstCall.args[0]).to.include({ sourceId: 'stripe:default:sub_1:2026-05-01T00:00:00.000Z' });
      expect(ctx.usage.grantCredits.secondCall.args[0]).to.include({ sourceId: 'stripe:default:sub_1:2026-06-01T00:00:00.000Z' });
    });

    it('uses provider period keys when a provider omits period dates', async () => {
      const ctx = createSubject();

      await ctx.subject.grantSubscriptionCredits({
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        billingAccountId: 42,
        provider: 'paypal',
        providerEnvironment: 'default',
        providerSubscriptionId: 'I-SUB',
        periodKey: 'event:WH-RENEWED-1'
      });

      expect(ctx.usage.grantCredits.calledWithMatch({
        sourceId: 'paypal:default:I-SUB:event:WH-RENEWED-1',
        grantType: 'monthly_subscription'
      })).to.equal(true);
    });

    it('includes explicit Apple and Google Play environments in canonical source ids', async () => {
      const ctx = createSubject();

      await ctx.subject.grantSubscriptionCredits({
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        billingAccountId: 42,
        provider: 'apple',
        providerEnvironment: 'sandbox',
        providerSubscriptionId: 'original_1',
        periodKey: 'period_1'
      });
      await ctx.subject.grantSubscriptionCredits({
        productCode: 'example_notes',
        planCode: 'pro_monthly',
        billingAccountId: 42,
        provider: 'google_play',
        providerEnvironment: 'test',
        providerSubscriptionId: 'chain_1',
        periodKey: 'period_1'
      });

      expect(ctx.usage.grantCredits.firstCall.args[0]).to.include({
        sourceId: 'apple:sandbox:original_1:period_1'
      });
      expect(ctx.usage.grantCredits.secondCall.args[0]).to.include({
        sourceId: 'google_play:test:chain_1:period_1'
      });
    });
  });

  describe('grantPurchaseCredits', () => {
    it('grants purchased top-up credits when the one-time plan has a top-up entitlement', async () => {
      const entitlements = {
        list: sinon.stub().resolves([{ featureKey: 'usage.ai_credits.topup', value: { type: 'number', value: 500 } }])
      };
      const ctx = createSubject({ entitlements });

      await ctx.subject.grantPurchaseCredits({
        productCode: 'example_notes',
        planCode: 'ai_credits_500',
        billingAccountId: 42,
        provider: 'paypal',
        purchaseId: 77,
        providerObjectId: 'capture_1'
      });

      expect(ctx.usage.grantCredits.calledWithMatch({
        productCode: 'example_notes',
        billingAccountId: 42,
        meterCode: 'ai_credits',
        grantType: 'purchased_topup',
        amount: 500,
        sourceProvider: 'paypal',
        sourceType: 'purchase',
        sourceId: 'paypal:default:capture_1'
      })).to.equal(true);
      expect(ctx.activity.record.calledWithMatch({ activityType: 'credit_grant', eventType: 'credit_grant.purchased_topup' })).to.equal(true);
    });
  });

  describe('revokeUnspentSubscriptionCredits', () => {
    it('revokes only the exact provider period grant', async () => {
      const ctx = createSubject();

      await ctx.subject.revokeUnspentSubscriptionCredits({
        productCode: 'example_notes',
        billingAccountId: 42,
        provider: 'google_play',
        providerEnvironment: 'test',
        providerSubscriptionId: 'chain_1',
        periodKey: 'order_1',
        reason: 'provider_revoked'
      });

      expect(ctx.usage.revokeUnspentBySource.calledOnceWithExactly({
        productCode: 'example_notes',
        billingAccountId: 42,
        sourceProvider: 'google_play',
        sourceType: 'subscription',
        sourceId: 'google_play:test:chain_1:order_1',
        reason: 'provider_revoked'
      })).to.equal(true);
    });
  });

  describe('revokeUnspentPurchaseCredits', () => {
    it('does not duplicate activity when an already-revoked grant is reconciled again', async () => {
      const usage = {
        revokeUnspentBySource: sinon.stub().resolves({
          grantId: '9',
          revokedAmount: 500,
          consumedAmount: 0,
          alreadyRevoked: true
        })
      };
      const ctx = createSubject({ usage });

      await ctx.subject.revokeUnspentPurchaseCredits({
        productCode: 'example_notes',
        billingAccountId: 42,
        provider: 'google_play',
        providerEnvironment: 'test',
        providerObjectId: 'token-hash',
        reason: 'void replay'
      });

      expect(ctx.activity.record.notCalled).to.equal(true);
      expect(ctx.timeline.append.notCalled).to.equal(true);
    });
  });
});
