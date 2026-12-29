import { expect } from 'chai';
import sinon from 'sinon';
import { EntitlementService } from '../../../../../src/modules/entitlements/application/EntitlementService.js';

const admin = { subject: 'admin-1', email: null, roles: [] };

describe('EntitlementService', () => {
  describe('list', () => {
    it('delegates plan-scoped listing to the entitlement repository', async () => {
      const entitlements = { list: sinon.stub().resolves([{ key: 'ai_assistant', value: true }]) };
      const service = new EntitlementService(entitlements as any, {} as any, {} as any);

      const result = await service.list('example_notes', 'pro_monthly');

      expect(result).to.deep.equal([{ key: 'ai_assistant', value: true }]);
      expect(entitlements.list.calledOnceWith('example_notes', 'pro_monthly')).to.equal(true);
    });
  });

  describe('replace', () => {
    it('requires the plan, replaces values, and audits before and after state', async () => {
      const before = [{ key: 'ai_assistant', value: false }];
      const after = [{ key: 'ai_assistant', value: true }];
      const entitlements = {
        list: sinon.stub().resolves(before),
        replace: sinon.stub().resolves(after)
      };
      const plans = { find: sinon.stub().resolves({ planCode: 'pro_monthly' }) };
      const auditLogs = { record: sinon.stub().resolves(undefined) };
      const service = new EntitlementService(entitlements as any, plans as any, auditLogs as any);

      const result = await service.replace('example_notes', 'pro_monthly', { ai_assistant: true }, { admin });

      expect(result).to.equal(after);
      expect(plans.find.calledOnceWith('example_notes', 'pro_monthly')).to.equal(true);
      expect(auditLogs.record.calledOnceWith(sinon.match({
        action: 'entitlements.replace',
        resourceId: 'example_notes/pro_monthly',
        before,
        after
      }))).to.equal(true);
    });
  });
});
