import { isRateLimitFailureReason } from '../../../src/http/limiting/RateLimitCounter.js';

const routes = new Set(['/internal/usage/reserve', '/internal/usage/commit', '/internal/usage/quote']);

export class CompiledRequestDiagnostics {
  private pending = '';
  private emitted = 0;

  constructor(private readonly report: (record: Record<string, string | number>) => void) {}

  response(route: string, status: number, value: unknown, durationMs: number): void {
    const fields = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    this.emit('response', { route, statusCode: status, durationMs, errorCode: fields.code });
  }

  observeOutput(chunk: Buffer): void {
    if (chunk.length > 65536) {
      this.pending = '';
      return;
    }

    const lines = (this.pending + chunk.toString('utf8')).split(/\r?\n/);
    this.pending = lines.pop() ?? '';
    if (this.pending.length > 4096) this.pending = '';
    for (const line of lines) this.observeLine(line);
  }

  private observeLine(line: string): void {
    if (line.length > 4096 || this.emitted >= 20) return;

    const marker = line.indexOf(': http.request ');
    const json = marker >= 0 ? line.slice(marker + ': http.request '.length) : line;
    try {
      const fields: unknown = JSON.parse(json);
      if (!fields || typeof fields !== 'object') return;

      const record = fields as Record<string, unknown>;
      if (marker < 0 && record.message !== 'http.request') return;
      this.emit('request-log', record);
    } catch {
      // Never retain raw output, malformed records, or arbitrary problem details.
    }
  }

  private emit(source: string, fields: Record<string, unknown>): void {
    // Startup intentionally probes 503 readiness during the natural quarantine.
    // Those probes must not consume the later workload-failure evidence budget.
    if (fields.route === '/ready' || fields.route === '/health') return;

    const status = fields.statusCode;
    if (this.emitted >= 20 || typeof status !== 'number' || !Number.isInteger(status) || status < 500 || status > 599) return;

    const duration = fields.durationMs;
    this.emitted++;
    this.report({
      source,
      status,
      route: typeof fields.route === 'string' && routes.has(fields.route) ? fields.route : 'other',
      durationMs: typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 && duration <= 3600000
        ? Math.round(duration) : -1,
      code: fields.errorCode === 'billing_rate_limit_unavailable' ? fields.errorCode : 'unknown',
      reason: isRateLimitFailureReason(fields.rateLimitFailureReason) ? fields.rateLimitFailureReason : 'unknown'
    });
  }
}
