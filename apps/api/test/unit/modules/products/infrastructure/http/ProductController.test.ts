import { expect } from 'chai';
import sinon from 'sinon';
import httpMocks from 'node-mocks-http';
import { ProductController } from '../../../../../../src/modules/products/infrastructure/http/ProductController.js';

describe('ProductController', () => {
  describe('create', () => {
    it('delegates creation to ProductService and returns 201', async () => {
      const product = {
        id: 1,
        productCode: 'example_notes',
        name: 'Example Notes',
        description: null,
        defaultProvider: 'stripe',
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      const service = { create: sinon.stub().resolves(product) };
      const controller = new ProductController(service as any);
      const req = httpMocks.createRequest({
        method: 'POST',
        body: { productCode: 'example_notes', name: 'Example Notes' },
        adminIdentity: { subject: 'admin', email: null, roles: [] }
      } as any);
      const res = httpMocks.createResponse();

      await controller.create(req as any, res as any);

      expect(res.statusCode).to.equal(201);
      expect(JSON.parse(res._getData()).productCode).to.equal('example_notes');
      expect(service.create.calledOnce).to.equal(true);
    });
  });
});
