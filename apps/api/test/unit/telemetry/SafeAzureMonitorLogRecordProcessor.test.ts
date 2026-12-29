import { expect } from 'chai';
import type { SdkLogRecord } from '@opentelemetry/sdk-logs';
import { sanitizeLogRecord } from '../../../src/telemetry/SafeAzureMonitorLogRecordProcessor.js';
import { safeErrorMetadata, sanitizeLogMetadata } from '../../../src/telemetry/SafeTelemetry.js';

describe('SafeAzureMonitorLogRecordProcessor', () => {
  it('retains only allowlisted operational fields and strips sensitive fixtures', () => {
    const attributes: Record<string, unknown> = {
      workerName: 'billing-job-worker',
      outcome: 'failed',
      attemptCount: 2,
      jobRecordId: 739869,
      jobType: 'google-play.reconcile',
      purchaseRecordId: 2,
      retryDelayMs: 21600000,
      errorCode: 'purchase_not_found',
      traceId: '0123456789abcdef0123456789abcdef',
      rateLimitFailureReason: 'acquisition',
      error: 'secret-token user@example.test',
      cause: 'https://provider.test/path?token=secret-token',
      signedTransactionInfo: 'eyJhbGciOiJFUzI1NiJ9.secret.signature',
      authorization: 'Bearer secret-token',
      sql: 'select * from users where email = user@example.test'
    };
    const mutableRecord: { body: unknown; attributes: Record<string, unknown> } = {
      body: 'Worker failed with secret-token from user@example.test',
      attributes
    };
    const record = {
      ...mutableRecord,
      attributes,
      setBody(value: unknown) { mutableRecord.body = value; },
      setAttributes(value: Record<string, unknown>) { Object.assign(attributes, value); }
    } as unknown as SdkLogRecord;

    sanitizeLogRecord(record);

    expect(mutableRecord.body).to.equal('Billing application event.');
    expect(record.attributes).to.deep.equal({
      workerName: 'billing-job-worker',
      outcome: 'failed',
      attemptCount: 2,
      jobRecordId: 739869,
      jobType: 'google-play.reconcile',
      purchaseRecordId: 2,
      retryDelayMs: 21600000,
      errorCode: 'purchase_not_found',
      traceId: '0123456789abcdef0123456789abcdef',
      rateLimitFailureReason: 'acquisition'
    });
  });

  it('classifies errors without exporting their message or stack', () => {
    const error = Object.assign(new TypeError('secret-token user@example.test'), {
      code: 'ECONNRESET'
    });

    expect(safeErrorMetadata(error)).to.deep.equal({
      errorType: 'TypeError',
      errorCode: 'ECONNRESET'
    });
  });

  it('rejects URL-like and non-primitive values even under allowlisted names', () => {
    expect(sanitizeLogMetadata({
      operation: 'https://provider.test/path?token=secret-token',
      outcome: { value: 'failed' },
      statusCode: 503
    })).to.deep.equal({ statusCode: 503 });
  });

  it('preserves only a fixed rate-limit reason and isolates its hostile value getter', () => {
    expect(sanitizeLogMetadata({ rateLimitFailureReason: 'acquisition' }))
      .to.deep.equal({ rateLimitFailureReason: 'acquisition' });
    expect(sanitizeLogMetadata({ rateLimitFailureReason: 'private plain secret' })).to.deep.equal({});
    expect(sanitizeLogMetadata({ rateLimitFailureReason: { value: 'acquisition' } })).to.deep.equal({});
    const metadata = { get rateLimitFailureReason() { throw new Error('private getter'); } };
    expect(() => sanitizeLogMetadata(metadata)).not.to.throw();
    expect(sanitizeLogMetadata(metadata)).to.deep.equal({});
    expect(sanitizeLogMetadata(new Proxy({}, { ownKeys() { throw new Error('private proxy'); } }))).to.deep.equal({});
  });

  it('preserves only fixed transport reasons and phases, never private or coerced values', () => {
    for (const transportReason of ['io-inactivity', 'socket-error', 'remote-end', 'server-error']) {
      for (const transportPhase of ['initializing', 'leased']) {
        expect(sanitizeLogMetadata({ transportReason, transportPhase })).to.deep.equal({ transportReason, transportPhase });
      }
    }
    for (const value of ['private plain secret', 'LEASED', ' leased ', 1, true, { toString() { throw new Error('private'); } }]) {
      expect(sanitizeLogMetadata({ transportReason: value, transportPhase: value })).to.deep.equal({});
    }
    expect(sanitizeLogMetadata({ get transportReason() { throw new Error('private getter'); },
      get transportPhase() { throw new Error('private getter'); } })).to.deep.equal({});
  });
});
