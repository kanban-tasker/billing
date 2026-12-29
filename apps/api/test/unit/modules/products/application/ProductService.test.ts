import { expect } from 'chai';
import sinon from 'sinon';
import { ProductService } from '../../../../../src/modules/products/application/ProductService.js';

describe('ProductService', () => {
  describe('create', () => {
    it('creates a product and writes an audit log', async () => {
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
      const products = { create: sinon.stub().resolves(product), findByCode: sinon.stub(), update: sinon.stub(), list: sinon.stub() };
      const auditLogs = { record: sinon.stub().resolves() };
      const service = new ProductService(products as any, auditLogs as any);

      const result = await service.create(
        { productCode: 'example_notes', name: 'Example Notes', defaultProvider: 'stripe', enabled: true },
        { admin: { subject: 'admin', email: 'admin@example.com', roles: [] } }
      );

      expect(result.productCode).to.equal('example_notes');
      expect(auditLogs.record.calledOnce).to.equal(true);
      expect(auditLogs.record.firstCall.args[0].action).to.equal('product.create');
    });
  });
});
