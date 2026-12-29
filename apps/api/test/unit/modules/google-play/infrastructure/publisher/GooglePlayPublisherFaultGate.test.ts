import { expect } from 'chai';
import sinon from 'sinon';
import { GooglePlayPublisherError } from '../../../../../../src/modules/google-play/domain/GooglePlayPublisher.js';
import { GooglePlayPublisherFaultGate } from '../../../../../../src/modules/google-play/infrastructure/publisher/GooglePlayPublisherFaultGate.js';

describe('GooglePlayPublisherFaultGate', () => {
  it('does nothing when the play-local marker is absent', () => {
    const markerExists = sinon.stub().returns(false);
    const gate = new GooglePlayPublisherFaultGate(config('C:\\safe\\publisher-outage'), markerExists);

    expect(() => gate.assertAvailable()).not.to.throw();
    expect(markerExists.calledOnceWithExactly('C:\\safe\\publisher-outage')).to.equal(true);
  });

  it('returns a retryable provider outage while the marker exists', () => {
    const gate = new GooglePlayPublisherFaultGate(config('C:\\safe\\publisher-outage'), sinon.stub().returns(true));

    let thrown: unknown;
    try {
      gate.assertAvailable();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).to.be.instanceOf(GooglePlayPublisherError);
    expect(thrown).to.include({ code: 'publisher_test_outage', retryable: true, retryAfterMs: 1000 });
  });

  it('does not access the filesystem when the gate is disabled', () => {
    const markerExists = sinon.stub();
    const gate = new GooglePlayPublisherFaultGate(config(''), markerExists);

    gate.assertAvailable();

    expect(markerExists.called).to.equal(false);
  });
});

function config(markerPath: string) {
  return {
    getString: (key: string) => key === 'googlePlay.testFaults.publisherUnavailableMarkerPath' ? markerPath : ''
  } as any;
}
