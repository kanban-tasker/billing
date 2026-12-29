import { expect } from 'chai';
import httpMocks from 'node-mocks-http';
import sinon from 'sinon';
import { AccountDeletionInternalController } from '../../../../../../src/modules/accounts/infrastructure/http/AccountDeletionInternalController.js';
import { AccountDeletionService } from '../../../../../../src/modules/accounts/application/AccountDeletionService.js';
import type { ServiceRequest } from '../../../../../../src/modules/service-auth/infrastructure/http/AuthenticatedRequests.js';
import type { AccountDeletionSnapshot } from '../../../../../../src/modules/accounts/domain/AccountDeletionRepository.js';

describe('AccountDeletionInternalController', () => {
  function fixture() {
    const service = sinon.createStubInstance(AccountDeletionService);

    const operation: AccountDeletionSnapshot = {
      operationId: 'delete-one',
      status: 'pending',
      stage: 'snapshot_subscriptions',
      failureCode: null,
      result: null
    };

    service.accept.resolves(operation);
    service.status.resolves(operation);
    service.confirm.resolves({ ...operation, status: 'completed', stage: 'completed' });

    const controller = new AccountDeletionInternalController(service);

    const request = httpMocks.createRequest<ServiceRequest>({
      method: 'POST',
      params: { accountId: 'account-one', operationId: 'delete-one' },
      body: { accountType: 'user' },
      serviceIdentity: { issuer: 'local', productCode: 'notesx', clientId: 'fixture', scopes: ['billing.accounts.delete'] }
    });

    return { service, controller, request, response: httpMocks.createResponse() };
  }

  describe('accept', () => {
    it('uses authenticated product and route account identity with an explicit pending response', async () => {
      const f = fixture();

      await f.controller.accept(f.request, f.response);

      sinon.assert.calledOnceWithExactly(f.service.accept, {
        productCode: 'notesx',
        accountId: 'account-one',
        operationId: 'delete-one',
        accountType: 'user'
      });
      expect(f.response.statusCode).equal(202);
      expect(f.response.getHeader('Retry-After')).equal('30');
      expect(f.response._getJSONData().status).equal('pending');
    });

    it('does not accept body-supplied product/account/operation identities', async () => {
      const f = fixture();

      f.request.body = { accountType: 'user', productCode: 'foreign', accountId: 'foreign', operationId: 'foreign' };

      const [result] = await Promise.allSettled([f.controller.accept(f.request, f.response)]);

      expect(result.status).equal('rejected');
      sinon.assert.notCalled(f.service.accept);
    });
  });

  describe('status', () => {
    it('includes detailed results only on explicit ready request and uses service-owned product', async () => {
      const f = fixture();

      f.request.query = { includeResultDetails: 'true' };
      f.service.status.resolves({
        operationId: 'delete-one',
        status: 'ready_for_product_confirmation',
        stage: 'product_confirmation',
        failureCode: null,
        result: { canceledSubscriptionCount: 0, contactAnonymized: true, warningCodes: [] }
      });
      f.service.resultDetails.resolves({
        productCode: 'notesx',
        accountId: 'account-one',
        deleted: true,
        contactAnonymized: true,
        canceledSubscriptions: [],
        warnings: []
      });
      await f.controller.status(f.request, f.response);

      sinon.assert.calledOnceWithExactly(f.service.resultDetails, {
        productCode: 'notesx',
        accountId: 'account-one',
        operationId: 'delete-one'
      });
      expect(f.response._getJSONData().resultDetails.deleted).equal(true);
      sinon.assert.notCalled(f.service.confirm);
    });

    it('does not materialize incomplete results or accept malformed detail options', async () => {
      const f = fixture();

      f.request.query = { includeResultDetails: 'true' };
      await f.controller.status(f.request, f.response);

      expect(f.response.statusCode).equal(202);
      sinon.assert.notCalled(f.service.resultDetails);

      f.request.query = { includeResultDetails: ['true', 'false'] };

      const [result] = await Promise.allSettled([f.controller.status(f.request, f.response)]);

      expect(result.status).equal('rejected');
      sinon.assert.calledOnce(f.service.status);
    });

    it('does not treat attention as completed or emit a polling loop directive', async () => {
      const f = fixture();

      f.service.status.resolves({
        operationId: 'delete-one',
        status: 'attention',
        stage: 'provider_cleanup',
        failureCode: 'billing_operation_attention',
        result: null
      });
      await f.controller.status(f.request, f.response);

      expect(f.response.statusCode).equal(200);
      expect(f.response.getHeader('Retry-After')).equal(undefined);
      expect(f.response._getJSONData().status).equal('attention');
    });
  });

  describe('confirm', () => {
    it('confirms only the original authenticated scope and returns the durable status', async () => {
      const f = fixture();

      f.request.body = {};
      await f.controller.confirm(f.request, f.response);

      sinon.assert.calledOnceWithExactly(f.service.confirm, {
        productCode: 'notesx',
        accountId: 'account-one',
        operationId: 'delete-one'
      });
      expect(f.response.statusCode).equal(200);
      expect(f.response._getJSONData().status).equal('completed');
    });
  });
});
