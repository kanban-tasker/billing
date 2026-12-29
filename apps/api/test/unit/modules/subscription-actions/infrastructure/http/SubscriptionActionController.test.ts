import { expect } from 'chai';
import httpMocks from 'node-mocks-http';
import sinon from 'sinon';
import { SubscriptionActionController } from '../../../../../../src/modules/subscription-actions/infrastructure/http/SubscriptionActionController.js';

describe('SubscriptionActionController', () => {
  describe('cancel', () => {
    it('schedules cancellation at period end with admin context', async () => {
      const actions = { cancelAtPeriodEnd: sinon.stub().resolves({ accepted: true }) };
      const controller = new SubscriptionActionController(actions as any);
      const adminIdentity = { subject: 'admin-1', email: null, roles: [] };
      const req = httpMocks.createRequest({
        method: 'POST',
        params: { id: '5' },
        headers: { 'user-agent': 'unit-test' },
        adminIdentity
      } as any);
      Object.defineProperty(req, 'ip', { value: '127.0.0.1' });
      const res = httpMocks.createResponse();

      await controller.cancel(req as any, res as any);

      expect(res.statusCode).to.equal(202);
      expect(actions.cancelAtPeriodEnd.calledOnceWith(sinon.match({
        subscriptionId: 5,
        admin: adminIdentity,
        ipAddress: '127.0.0.1',
        userAgent: 'unit-test'
      }))).to.equal(true);
    });
  });

  describe('resume', () => {
    it('delegates resume with admin context', async () => {
      const actions = { resume: sinon.stub().resolves({ accepted: true }) };
      const controller = new SubscriptionActionController(actions as any);
      const adminIdentity = { subject: 'admin-1', email: null, roles: [] };
      const req = httpMocks.createRequest({
        method: 'POST',
        params: { id: '5' },
        headers: { 'user-agent': 'unit-test' },
        adminIdentity
      } as any);
      Object.defineProperty(req, 'ip', { value: '127.0.0.1' });
      const res = httpMocks.createResponse();

      await controller.resume(req as any, res as any);

      expect(res.statusCode).to.equal(202);
      expect(actions.resume.calledOnceWith(sinon.match({
        subscriptionId: 5,
        admin: adminIdentity
      }))).to.equal(true);
    });
  });

  describe('changePlan', () => {
    it('defaults return URLs and forwards the target plan', async () => {
      const actions = { changePlan: sinon.stub().resolves({ approvalUrl: 'https://provider.example/approve' }) };
      const controller = new SubscriptionActionController(actions as any);
      const adminIdentity = { subject: 'admin-1', email: null, roles: [] };
      const req = httpMocks.createRequest({
        method: 'POST',
        params: { id: '5' },
        body: { planCode: 'super_monthly' },
        headers: { 'user-agent': 'unit-test' },
        adminIdentity
      } as any);
      Object.defineProperty(req, 'ip', { value: '127.0.0.1' });
      const res = httpMocks.createResponse();

      await controller.changePlan(req as any, res as any);

      expect(res.statusCode).to.equal(202);
      expect(actions.changePlan.calledOnceWith(sinon.match({
        subscriptionId: 5,
        planCode: 'super_monthly',
        returnUrl: 'http://localhost:4001/health?subscription_change=success',
        cancelUrl: 'http://localhost:4001/health?subscription_change=cancel',
        admin: adminIdentity
      }))).to.equal(true);
    });
  });
});
