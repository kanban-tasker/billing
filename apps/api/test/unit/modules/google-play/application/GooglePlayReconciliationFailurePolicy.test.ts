import { expect } from 'chai';
import { GooglePlayReconciliationFailurePolicy } from '../../../../../src/modules/google-play/application/GooglePlayReconciliationFailurePolicy.js';
import { GooglePlayPublisherError } from '../../../../../src/modules/google-play/domain/GooglePlayPublisher.js';

describe('GooglePlayReconciliationFailurePolicy', () => {
  it('backs off temporary provider failures without ever quarantining them', () => {
    const now = new Date('2026-08-09T12:00:00Z');
    const first = GooglePlayReconciliationFailurePolicy.retry(
      new GooglePlayPublisherError('busy', 'publisher_429', true),
      0,
      now
    );
    const capped = GooglePlayReconciliationFailurePolicy.retry(
      new GooglePlayPublisherError('down', 'publisher_503', true),
      99,
      now
    );

    expect(first.errorCode).to.equal('publisher_429');
    expect(first.nextAttemptAt.toISOString()).to.equal('2026-08-09T12:01:00.000Z');
    expect(capped.nextAttemptAt.toISOString()).to.equal('2026-08-09T18:00:00.000Z');
  });

  it('honors a longer provider retry-after duration', () => {
    const now = new Date('2026-08-09T12:00:00Z');
    const decision = GooglePlayReconciliationFailurePolicy.retry(
      new GooglePlayPublisherError('busy', 'publisher_429', true, 10 * 60_000),
      0,
      now
    );
    expect(decision.nextAttemptAt.toISOString()).to.equal('2026-08-09T12:10:00.000Z');
  });
});
