import { expect } from 'chai';
import httpMocks from 'node-mocks-http';
import sinon from 'sinon';
import { AppleAdminController } from '../../../../../../src/modules/apple/infrastructure/http/AppleAdminController.js';

describe('AppleAdminController', () => {
  describe('requestTestNotification', () => {
    it('requests a test notification and returns 202', async () => {
      const apple = {
        requestTestNotification: sinon.stub().resolves({ testNotificationToken: 'token-1' }),
        getTestNotificationStatus: sinon.stub()
      };
      const controller = new AppleAdminController(apple as any);
      const req = httpMocks.createRequest();
      const res = httpMocks.createResponse();

      await controller.requestTestNotification(req as any, res as any);

      expect(res.statusCode).to.equal(202);
      expect(JSON.parse(res._getData())).to.deep.equal({ testNotificationToken: 'token-1' });
    });
  });

  describe('getTestNotificationStatus', () => {
    it('loads status for the requested Apple test-notification token', async () => {
      const apple = {
        requestTestNotification: sinon.stub(),
        getTestNotificationStatus: sinon.stub().resolves({ status: 'SEND_ATTEMPT_SUCCEEDED' })
      };
      const controller = new AppleAdminController(apple as any);
      const req = httpMocks.createRequest({ params: { token: 'token-1' } });
      const res = httpMocks.createResponse();

      await controller.getTestNotificationStatus(req as any, res as any);

      expect(res.statusCode).to.equal(200);
      expect(JSON.parse(res._getData())).to.deep.equal({ status: 'SEND_ATTEMPT_SUCCEEDED' });
      expect(apple.getTestNotificationStatus.calledOnceWith('token-1')).to.equal(true);
    });
  });
});
