import { expect } from 'chai';
import { safeErrorMetadata, sanitizeLogMetadata } from '../../../src/telemetry/SafeTelemetry.js';

describe('SafeTelemetry', () => {
  describe('safeErrorMetadata', () => {
    it('preserves fixed provider failure codes without messages, tokens or arbitrary codes', () => {
      for (const code of ['purchase_not_found', 'publisher_configuration_error', 'publisher_network_error',
        'publisher_auth_request_failed', 'publisher_auth_unavailable', 'publisher_invalid_response',
        'publisher_invalid_pagination', 'publisher_http_429', 'publisher_http_503',
        'google_play_operation_busy', 'test_purchase_not_authorized']) {
        expect(safeErrorMetadata(Object.assign(new Error('token and private payload'), { code })))
          .to.deep.equal({ errorType: 'Error', errorCode: code });
      }
      for (const code of ['publisher_http_secret', 'publisher_http_999', 'publisher_http_200', 'private_value']) {
        expect(safeErrorMetadata(Object.assign(new Error('private'), { code })).errorCode)
          .to.equal('operation_failed');
      }
    });
  });

  describe('sanitizeLogMetadata', () => {
    it('retains only numeric record correlation and fixed job types for the new diagnostic fields', () => {
      expect(sanitizeLogMetadata({ jobRecordId: 123, purchaseRecordId: 2,
        jobType: 'google-play.reconcile', attemptCount: 3, retryDelayMs: 60000,
        purchaseTokenHash: 'a'.repeat(64), payload: 'secret' }))
        .to.deep.equal({ jobRecordId: 123, purchaseRecordId: 2, jobType: 'google-play.reconcile',
          attemptCount: 3, retryDelayMs: 60000 });
      expect(sanitizeLogMetadata({ jobRecordId: 'secret', purchaseRecordId: -1,
        jobType: 'private value', retryDelayMs: -1 })).to.deep.equal({});
      for (const jobType of ['review-access.finalize-expiry', 'review-access.finalize-revocation']) {
        expect(sanitizeLogMetadata({ jobType })).to.deep.equal({ jobType });
      }
    });
  });
});
