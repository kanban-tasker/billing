import { expect } from 'chai';
import sinon from 'sinon';
import { PlanService } from '../../../../../src/modules/plans/application/PlanService.js';

const admin = { subject: 'admin-1', email: null, roles: [] };

describe('PlanService', () => {
  describe('list', () => {
    it('delegates product-scoped listing to the plan repository', async () => {
      const plans = { list: sinon.stub().resolves([{ planCode: 'pro_monthly' }]) };
      const service = new PlanService(plans as any, {} as any, {} as any);

      const result = await service.list('example_notes');

      expect(result).to.deep.equal([{ planCode: 'pro_monthly' }]);
      expect(plans.list.calledOnceWith('example_notes')).to.equal(true);
    });
  });

  describe('create', () => {
    it('requires the product, creates the plan, and audits the mutation', async () => {
      const plan = { productCode: 'example_notes', planCode: 'pro_monthly', displayName: 'Pro Monthly' };
      const plans = { create: sinon.stub().resolves(plan) };
      const products = { findByCode: sinon.stub().resolves({ productCode: 'example_notes' }) };
      const auditLogs = { record: sinon.stub().resolves(undefined) };
      const service = new PlanService(plans as any, products as any, auditLogs as any);

      const result = await service.create('example_notes', { planCode: 'pro_monthly', displayName: 'Pro Monthly' } as any, { admin });

      expect(result).to.equal(plan);
      expect(products.findByCode.calledOnceWith('example_notes')).to.equal(true);
      expect(plans.create.calledOnce).to.equal(true);
      expect(auditLogs.record.calledOnceWith(sinon.match({
        action: 'plan.create',
        resourceId: 'example_notes/pro_monthly',
        after: plan
      }))).to.equal(true);
    });
  });

  describe('update', () => {
    it('loads before state, updates, and records an audit entry', async () => {
      const before = { productCode: 'example_notes', planCode: 'pro_monthly', displayName: 'Pro Monthly' };
      const after = { ...before, displayName: 'Pro' };
      const plans = {
        find: sinon.stub().resolves(before),
        update: sinon.stub().resolves(after)
      };
      const auditLogs = { record: sinon.stub().resolves(undefined) };
      const service = new PlanService(plans as any, {} as any, auditLogs as any);

      const result = await service.update('example_notes', 'pro_monthly', { displayName: 'Pro' } as any, { admin });

      expect(result).to.equal(after);
      expect(auditLogs.record.calledOnceWith(sinon.match({
        action: 'plan.update',
        before,
        after
      }))).to.equal(true);
    });
  });
});
