import { expect } from 'chai';
import { CompiledRequestDiagnostics } from '../../integration/fixtures/CompiledRequestDiagnostics.js';

describe('CompiledRequestDiagnostics', () => {
  function fixture() {
    const records: Array<Record<string, string | number>> = [];
    const diagnostics = new CompiledRequestDiagnostics(record => records.push(record));
    return { diagnostics, records };
  }

  it('retains only fixed response fields without body, tokens, identifiers or arbitrary routes', () => {
    const { diagnostics, records } = fixture();
    diagnostics.response('/internal/usage/reserve', 503, {
      code: 'billing_rate_limit_unavailable', detail: 'secret', traceId: 'private'
    }, 12.5);
    expect(records).to.deep.equal([{
      source: 'response', status: 503, route: '/internal/usage/reserve', durationMs: 13,
      code: 'billing_rate_limit_unavailable', reason: 'unknown'
    }]);
    diagnostics.response('/secret/account', 500, { code: 'secret' }, Infinity);
    expect(records[1]).to.include({ route: 'other', durationMs: -1, code: 'unknown' });
  });

  it('recovers the existing fixed limiter reason from chunked development and JSON logs', () => {
    const { diagnostics, records } = fixture();
    const meta = { route: '/internal/usage/reserve', statusCode: 503, durationMs: 503,
      errorCode: 'billing_rate_limit_unavailable', rateLimitFailureReason: 'acquisition', token: 'secret' };
    const line = '2026-10-29 error: http.request ' + JSON.stringify(meta) + '\n';
    diagnostics.observeOutput(Buffer.from(line.slice(0, 60)));
    diagnostics.observeOutput(Buffer.from(line.slice(60)));
    diagnostics.observeOutput(Buffer.from(JSON.stringify({ message: 'http.request', ...meta }) + '\n'));
    expect(records).to.have.length(2);
    expect(records[0]).to.deep.equal(records[1]);
    expect(records[0]).to.include({ source: 'request-log', reason: 'acquisition' });
    expect(JSON.stringify(records)).not.to.contain('secret');
  });

  it('ignores healthy, malformed, oversized and unrelated logs and bounds failure output', () => {
    const { diagnostics, records } = fixture();
    diagnostics.response('/internal/usage/reserve', 200, {}, 1);
    diagnostics.observeOutput(Buffer.from('not-json\n' + JSON.stringify({ message: 'other', statusCode: 503 }) + '\n'));
    diagnostics.observeOutput(Buffer.alloc(65537, 'x'));
    diagnostics.observeOutput(Buffer.from('x'.repeat(5000) + '\n'));
    expect(records).to.have.length(0);
    for (let i = 0; i < 25; i++) diagnostics.response('/internal/usage/commit', 503, null, 2);
    expect(records).to.have.length(20);
    expect(records.every(record => record.code === 'unknown' && record.reason === 'unknown')).to.equal(true);
  });

  it('does not expose unrecognized failure reasons or trust numeric strings', () => {
    const { diagnostics, records } = fixture();
    diagnostics.observeOutput(Buffer.from(JSON.stringify({ message: 'http.request', statusCode: '503' }) + '\n'));
    diagnostics.observeOutput(Buffer.from(JSON.stringify({ message: 'http.request', statusCode: 503,
      rateLimitFailureReason: 'secret', durationMs: -2 }) + '\n'));
    expect(records).to.have.length(1);
    expect(records[0]).to.include({ reason: 'unknown', durationMs: -1 });
  });

  it('reserves failure evidence for traffic after expected startup readiness probes', () => {
    const { diagnostics, records } = fixture();
    for (let i = 0; i < 100; i++) {
      diagnostics.observeOutput(Buffer.from(JSON.stringify({ message: 'http.request', route: '/ready', statusCode: 503 }) + '\n'));
    }
    diagnostics.response('/health', 503, {}, 1);
    diagnostics.response('/internal/usage/reserve', 503, { code: 'billing_rate_limit_unavailable' }, 4);
    expect(records).to.have.length(1);
    expect(records[0]).to.include({ route: '/internal/usage/reserve', code: 'billing_rate_limit_unavailable' });
  });
});
