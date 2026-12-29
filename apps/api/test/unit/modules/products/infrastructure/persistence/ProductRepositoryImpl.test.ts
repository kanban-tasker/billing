import { expect } from 'chai';
import sinon from 'sinon';
import { ProductRepositoryImpl } from '../../../../../../src/modules/products/infrastructure/persistence/ProductRepositoryImpl.js';

describe('ProductRepositoryImpl', () => {
  describe('list', () => {
    it('maps DAO rows to product DTOs', async () => {
      const now = new Date();
      const dao = {
        list: sinon.stub().resolves([
          {
            id: 1,
            product_code: 'example_notes',
            name: 'Example Notes',
            description: null,
            default_provider: 'stripe',
            enabled: 1,
            created_at: now,
            updated_at: now
          }
        ])
      };
      const repo = new ProductRepositoryImpl(dao as any);

      const products = await repo.list();

      expect(products[0]?.productCode).to.equal('example_notes');
      expect(products[0]?.defaultProvider).to.equal('stripe');
    });
  });
});
