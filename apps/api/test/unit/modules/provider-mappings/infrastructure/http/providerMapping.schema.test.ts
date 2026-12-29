import { expect } from 'chai';
import { providerMappingSchema } from '../../../../../../src/modules/provider-mappings/infrastructure/http/providerMapping.schema.js';

describe('providerMappingSchema', () => {
  it('accepts Google Play catalog mappings', () => {
    const result = providerMappingSchema.safeParse({
      productCode: 'example_notes',
      planCode: 'personal_monthly',
      provider: 'google_play',
      providerProductId: 'personal_monthly',
      providerPriceId: 'subscription:personal_monthly:monthly',
      currency: 'usd',
      unitAmount: 799,
      metadata: {
        packageName: 'org.example.notes',
        productType: 'subscription',
        basePlanId: 'monthly',
        creditAmount: null
      }
    });

    expect(result.success).to.equal(true);
  });
});
