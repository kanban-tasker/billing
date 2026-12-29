import { expect } from 'chai';
import sinon from 'sinon';
import { HttpError } from '../../../../../../src/http/errors.js';
import { GoogleOidcRtdnAuthenticator } from '../../../../../../src/modules/google-play/infrastructure/security/GoogleOidcRtdnAuthenticator.js';

describe('GoogleOidcRtdnAuthenticator', () => {
  it('rejects missing bearer credentials before token verification', async () => {
    const verifyToken = sinon.stub();
    const authenticator = new GoogleOidcRtdnAuthenticator(config(), verifyToken);

    const error = await rejected(() => authenticator.verify(undefined));

    expect(error).to.be.instanceOf(HttpError);
    expect((error as HttpError).status).to.equal(401);
    expect(verifyToken.notCalled).to.equal(true);
  });

  it('requires a verified exact Pub/Sub service-account identity', async () => {
    const wrongEmail = new GoogleOidcRtdnAuthenticator(
      config(),
      sinon.stub().resolves({ email_verified: true, email: 'other@example.iam.gserviceaccount.com' })
    );
    const unverified = new GoogleOidcRtdnAuthenticator(
      config(),
      sinon.stub().resolves({ email_verified: false, email: 'push@example.iam.gserviceaccount.com' })
    );

    expect((await rejected(() => wrongEmail.verify('Bearer token'))) as HttpError).to.include({ status: 401 });
    expect((await rejected(() => unverified.verify('Bearer token'))) as HttpError).to.include({ status: 401 });
  });

  it('passes the configured audience and accepts the exact verified identity', async () => {
    const verifyToken = sinon.stub().resolves({
      email_verified: true,
      email: 'push@example.iam.gserviceaccount.com'
    });
    const authenticator = new GoogleOidcRtdnAuthenticator(config(), verifyToken);

    await authenticator.verify('Bearer signed-token');

    expect(verifyToken.calledWith('signed-token', 'https://billing.example/google-play/rtdn')).to.equal(true);
  });
});

function config() {
  return {
    getString: (key: string) => key.endsWith('pubSubAudience')
      ? 'https://billing.example/google-play/rtdn'
      : 'push@example.iam.gserviceaccount.com'
  } as any;
}

async function rejected(operation: () => Promise<void>): Promise<unknown> {
  try {
    await operation();
    return null;
  } catch (error) {
    return error;
  }
}
