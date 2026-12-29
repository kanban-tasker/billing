import { expect } from 'chai';
import sinon from 'sinon';
import { EntraAccessTokenProvider } from '../../../../../../src/modules/product-events/infrastructure/delivery/ProductEventHttpDeliveryClient.js';

describe('EntraAccessTokenProvider', () => {
  it('reuses one credential so Azure Identity can cache tokens between deliveries', async () => {
    const credential = {
      getToken: sinon.stub().resolves({ token: 'access-token' })
    };
    const credentialFactory = sinon.stub().resolves(credential);
    const provider = new EntraAccessTokenProvider(credentialFactory);
    const subscriber = {
      key: 'notesx',
      enabled: true,
      productCode: 'example_notes',
      url: 'https://example.test/internal/billing/events',
      authMode: 'entra' as const,
      eventTypes: [],
      entraScope: 'api://notesx/.default'
    };

    expect(await provider.getToken(subscriber)).to.equal('access-token');
    expect(await provider.getToken(subscriber)).to.equal('access-token');

    expect(credentialFactory.calledOnce).to.equal(true);
    expect(credential.getToken.calledTwice).to.equal(true);
    expect(credential.getToken.alwaysCalledWithExactly('api://notesx/.default')).to.equal(true);
  });
});
