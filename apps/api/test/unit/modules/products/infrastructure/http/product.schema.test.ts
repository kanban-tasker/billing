import { expect } from 'chai';
import { productSchema } from '../../../../../../src/modules/products/infrastructure/http/product.schema.js';

describe('productSchema', () => {
  it('accepts Google Play as an explicit product default provider', () => {
    const result = productSchema.safeParse({
      productCode: 'android_only_product',
      name: 'Android-only product',
      defaultProvider: 'google_play',
      enabled: true
    });

    expect(result.success).to.equal(true);
  });
});
