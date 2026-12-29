import { expect } from 'chai';
import sinon from 'sinon';
import type { GooglePlayPublisher } from '../../../../../../src/modules/google-play/domain/GooglePlayPublisher.js';
import { GooglePlayPublisherError } from '../../../../../../src/modules/google-play/domain/GooglePlayPublisher.js';
import { createConfiguredGooglePlayPublisher } from '../../../../../../src/modules/google-play/infrastructure/publisher/ConfiguredGooglePlayPublisher.js';

describe('createConfiguredGooglePlayPublisher', () => {
  it('does not initialize Publisher authentication when Google Play is disabled', async () => {
    const enabledFactory = sinon.stub<[], GooglePlayPublisher>();
    const publisher = createConfiguredGooglePlayPublisher(config(false), enabledFactory);

    expect(enabledFactory.called).to.equal(false);

    const error = await publisher.listVoidedPurchases({
      packageName: 'org.example.notes',
      startTime: new Date('2026-08-20T00:00:00Z')
    }).catch((caught: unknown) => caught);
    expect(error).to.be.instanceOf(GooglePlayPublisherError);
    expect((error as GooglePlayPublisherError).code).to.equal('google_play_disabled');
    expect((error as GooglePlayPublisherError).retryable).to.equal(false);
  });

  it('constructs the real Publisher adapter when Google Play is enabled', () => {
    const expected = {} as GooglePlayPublisher;
    const enabledFactory = sinon.stub<[], GooglePlayPublisher>().returns(expected);

    const publisher = createConfiguredGooglePlayPublisher(config(true), enabledFactory);

    expect(publisher).to.equal(expected);
    expect(enabledFactory.calledOnce).to.equal(true);
  });
});

function config(enabled: boolean) {
  return {
    getBoolean: (key: string) => key === 'googlePlay.enabled' && enabled
  } as any;
}
