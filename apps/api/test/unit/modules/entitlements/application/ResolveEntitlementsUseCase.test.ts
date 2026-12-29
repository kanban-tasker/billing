import { expect } from 'chai';
import sinon from 'sinon';
import { Container } from 'inversify';
import { TYPES } from '../../../../../src/di/types.js';
import { ResolveEntitlementsUseCase } from '../../../../../src/modules/entitlements/application/ResolveEntitlementsUseCase.js';

function entitlement(featureKey: string, value: boolean | number | string) {
  const valueType = typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'string';
  return {
    id: Math.floor(Math.random() * 100000),
    productCode: 'example_notes',
    planCode: 'test',
    featureKey,
    value: { type: valueType, value },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

describe('ResolveEntitlementsUseCase', () => {
  describe('execute', () => {
    it('loads fresh grants by external account without a separate account lookup', async () => {
      const status = { execute: sinon.stub().resolves({
        productCode: 'example_notes', accountId: 'user-1', accountType: 'user',
        planCode: 'free', subscriptionStatus: 'none'
      }) };
      const entitlements = { list: sinon.stub().resolves([entitlement('max_boards', 3)]) };
      const accounts = { findRow: sinon.stub().rejects(new Error('Redundant account lookup')) };
      const grants = { listForAccount: sinon.stub().resolves([]), listForExternalAccount: sinon.stub().resolves([]) };
      const metrics = { recordEntitlementCheck: sinon.stub() };
      const container = new Container();
      container.bind(TYPES.GetBillingStatusUseCase).toConstantValue(status);
      container.bind(TYPES.EntitlementRepository).toConstantValue(entitlements);
      container.bind(TYPES.AccountRepository).toConstantValue(accounts);
      container.bind(TYPES.EntitlementGrantRepository).toConstantValue(grants);
      container.bind(TYPES.MetricsService).toConstantValue(metrics);
      container.bind(ResolveEntitlementsUseCase).toSelf();

      const result = await container.get(ResolveEntitlementsUseCase).execute('example_notes', 'user-1');

      expect(result.features.max_boards).to.equal(3);
      expect(grants.listForExternalAccount.calledOnceWithExactly('example_notes', 'user-1')).to.equal(true);
      expect(accounts.findRow.called).to.equal(false);
      expect(grants.listForAccount.called).to.equal(false);
    });

    for (const accessSource of ['provider_subscription', 'complimentary']) {
      it(`resolves the current 25 GB Personal catalog for ${accessSource}`, async () => {
        const getBillingStatus = { execute: sinon.stub().resolves({
          productCode: 'example_notes', accountId: 'user-1', accountType: 'user',
          planCode: 'personal_monthly', subscriptionStatus: 'active', accessSource
        }) };
        const entitlements = { list: sinon.stub().resolves([
          entitlement('attachments.enabled', true),
          entitlement('attachments.storage_bytes', 26_843_545_600)
        ]) };
        const grants = { listForExternalAccount: sinon.stub().resolves([]) };
        const metrics = { recordEntitlementCheck: sinon.stub() };
        const subject = new ResolveEntitlementsUseCase(
          getBillingStatus as never, entitlements as never, grants as never, metrics as never);

        const result = await subject.execute('example_notes', 'user-1');
        expect(entitlements.list.calledOnceWith('example_notes', 'personal_monthly')).to.equal(true);
        expect(result.features['attachments.storage_bytes']).to.equal(26_843_545_600);
        expect(result.features['attachments.enabled']).to.equal(true);
      });
    }

    it('returns Free Cloud entitlements when there is no active paid subscription', async () => {
      const getBillingStatus = {
        execute: sinon.stub().resolves({
          productCode: 'example_notes',
          accountId: 'user-1',
          accountType: 'user',
          planCode: null,
          subscriptionStatus: 'none'
        })
      };
      const entitlements = {
        list: sinon.stub().resolves([
          entitlement('workspace_access', true),
          entitlement('ai_assistant', false),
          entitlement('max_boards', 3),
          entitlement('max_tasks', 75),
          entitlement('attachments.enabled', false),
          entitlement('attachments.storage_bytes', 0)
        ])
      };
      const grants = { listForExternalAccount: sinon.stub().resolves([]) };
      const metrics = { recordEntitlementCheck: sinon.stub() };
      const subject = new ResolveEntitlementsUseCase(
        getBillingStatus as any,
        entitlements as any,
        grants as any,
        metrics as any);

      const result = await subject.execute('example_notes', 'user-1');

      expect(entitlements.list.calledOnceWith('example_notes', 'free')).to.equal(true);
      expect(result.planCode).to.equal('free');
      expect(result.features.workspace_access).to.equal(true);
      expect(result.features.ai_assistant).to.equal(false);
      expect(result.features.max_boards).to.equal(3);
      expect(result.features.max_tasks).to.equal(75);
      expect(result.features['attachments.enabled']).to.equal(false);
      expect(result.features['attachments.storage_bytes']).to.equal(0);
    });

    it('falls back to Free Cloud when a paid subscription is canceled', async () => {
      const getBillingStatus = {
        execute: sinon.stub().resolves({
          productCode: 'example_notes',
          accountId: 'user-1',
          accountType: 'user',
          planCode: 'pro_monthly',
          subscriptionStatus: 'canceled'
        })
      };
      const entitlements = { list: sinon.stub().resolves([entitlement('workspace_access', true)]) };
      const grants = { listForExternalAccount: sinon.stub().resolves([]) };
      const metrics = { recordEntitlementCheck: sinon.stub() };
      const subject = new ResolveEntitlementsUseCase(
        getBillingStatus as any,
        entitlements as any,
        grants as any,
        metrics as any);

      const result = await subject.execute('example_notes', 'user-1');

      expect(entitlements.list.calledOnceWith('example_notes', 'free')).to.equal(true);
      expect(result.planCode).to.equal('free');
    });

    it('keeps paid plan entitlements for active paid subscriptions', async () => {
      const getBillingStatus = {
        execute: sinon.stub().resolves({
          productCode: 'example_notes',
          accountId: 'user-1',
          accountType: 'user',
          planCode: 'pro_monthly',
          subscriptionStatus: 'active'
        })
      };
      const entitlements = { list: sinon.stub().resolves([entitlement('ai_assistant', true)]) };
      const grants = { listForExternalAccount: sinon.stub().resolves([]) };
      const metrics = { recordEntitlementCheck: sinon.stub() };
      const subject = new ResolveEntitlementsUseCase(
        getBillingStatus as any,
        entitlements as any,
        grants as any,
        metrics as any);

      const result = await subject.execute('example_notes', 'user-1');

      expect(entitlements.list.calledOnceWith('example_notes', 'pro_monthly')).to.equal(true);
      expect(result.planCode).to.equal('pro_monthly');
      expect(result.features.ai_assistant).to.equal(true);
    });

    it('uses fresh account grants on every request and retains catalog fallback after revocation', async () => {
      const status = { execute: sinon.stub().resolves({
        productCode: 'example_notes', accountId: 'user-1', accountType: 'user',
        planCode: 'free', subscriptionStatus: 'none'
      }) };
      const catalog = { list: sinon.stub().resolves([entitlement('max_boards', 3)]) };
      const grants = { listForExternalAccount: sinon.stub() };
      grants.listForExternalAccount.onFirstCall().resolves([entitlement('max_boards', 12)]);
      grants.listForExternalAccount.onSecondCall().resolves([]);
      const metrics = { recordEntitlementCheck: sinon.stub() };
      const subject = new ResolveEntitlementsUseCase(status as never, catalog as never, grants as never, metrics as never);

      expect((await subject.execute('example_notes', 'user-1')).features.max_boards).to.equal(12);
      expect((await subject.execute('example_notes', 'user-1')).features.max_boards).to.equal(3);
      expect(status.execute.callCount).to.equal(2);
      expect(catalog.list.callCount).to.equal(2);
      expect(grants.listForExternalAccount.alwaysCalledWithExactly('example_notes', 'user-1')).to.equal(true);
      expect(grants.listForExternalAccount.callCount).to.equal(2);
      expect(metrics.recordEntitlementCheck.firstCall.args).to.deep.equal([{ productCode: 'example_notes', featureCount: 2 }]);
      expect(metrics.recordEntitlementCheck.secondCall.args).to.deep.equal([{ productCode: 'example_notes', featureCount: 1 }]);
    });

    it('propagates a failed fresh grant lookup without returning catalog-only success', async () => {
      const failure = new Error('Synthetic grant query failed');
      const status = { execute: sinon.stub().resolves({
        productCode: 'example_notes', accountId: 'user-1', accountType: 'user',
        planCode: 'free', subscriptionStatus: 'none'
      }) };
      const catalog = { list: sinon.stub().resolves([entitlement('max_boards', 3)]) };
      const grants = { listForExternalAccount: sinon.stub().rejects(failure) };
      const metrics = { recordEntitlementCheck: sinon.stub() };
      const subject = new ResolveEntitlementsUseCase(status as never, catalog as never, grants as never, metrics as never);

      expect((await Promise.allSettled([subject.execute('example_notes', 'user-1')]))[0])
        .to.deep.equal({ status: 'rejected', reason: failure });
      expect(grants.listForExternalAccount.calledOnceWithExactly('example_notes', 'user-1')).to.equal(true);
      expect(metrics.recordEntitlementCheck.called).to.equal(false);
    });
  });
});
