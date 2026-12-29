import { expect } from 'chai';
import httpMocks from 'node-mocks-http';
import sinon from 'sinon';
import { HttpError } from '../../../../../../src/http/errors.js';
import { GooglePlayPublisherError } from '../../../../../../src/modules/google-play/domain/GooglePlayPublisher.js';
import { GooglePlayInternalController } from '../../../../../../src/modules/google-play/infrastructure/http/GooglePlayInternalController.js';

describe('GooglePlayInternalController', () => {
  it('maps a retryable Publisher outage to a stable service-unavailable response', async () => {
    const googlePlay = {
      verify: sinon.stub().rejects(new GooglePlayPublisherError('Provider detail', 'publisher_http_500', true))
    };
    const controller = new GooglePlayInternalController(googlePlay as any);
    const req = httpMocks.createRequest({
      method: 'POST',
      body: {
        accountId: 'account-1',
        accountType: 'user',
        packageName: 'org.example.notes.staging',
        productId: 'personal_monthly',
        purchaseToken: 'redacted-test-token',
        productType: 'subscription'
      },
      serviceIdentity: { productCode: 'example_notes' }
    } as any);
    const res = httpMocks.createResponse();

    let thrown: unknown;
    try {
      await controller.verifyPurchase(req as any, res as any);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).to.be.instanceOf(HttpError);
    expect(thrown).to.include({
      status: 503,
      code: 'google_play_publisher_temporarily_unavailable'
    });
    expect((thrown as HttpError).detail).not.to.contain('Provider detail');
  });
});
