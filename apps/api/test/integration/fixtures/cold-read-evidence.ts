type Phase = 'cold' | 'warm';
type Metric = { count: number; totalMs: number; maximumMs: number; failed: number };
const stages = new Set(['request', 'service-auth', 'service-client', 'pool-acquire', 'query-execution']);
const operations = new Set(['status', 'entitlements', 'usage-summary']);
const outcomes = new Set(['success', 'failed', 'aborted', 'unobserved']);
const limiterReasons = new Set(['closed', 'admission', 'deadline', 'acquisition', 'lock-timeout',
  'statement-timeout', 'connection', 'store', 'unknown']);

export function coldReadOptions(environment: NodeJS.ProcessEnv) {
  const accounts = integer(environment.BILLING_COLD_ACCOUNTS, 300, 3, 6000);
  const rate = integer(environment.BILLING_COLD_REQUESTS_PER_SECOND, 50, 1, 200);
  const retained = integer(environment.BILLING_COLD_RETAINED_KEYS, 0, 0, 90000);
  if (![0, 30000, 90000].includes(retained) || 2 * accounts / rate > 45) {
    throw new Error('Cold-read fixture requires a bounded cardinality and a paired schedule within 45 seconds.');
  }
  return { accounts, rate, retained };
}

function integer(value: string | undefined, fallback: number, minimum: number, maximum: number): number {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum || value?.trim() === '') {
    throw new Error('Cold-read fixture setting is outside its fixed bounds.');
  }
  return number;
}

export function coldReadRequestId(phase: Phase, index: number): string {
  return (phase === 'cold' ? '1' : '2') + index.toString(16).padStart(31, '0');
}

export function coldPhaseComplete(accounts: number, before: number, after: number,
  phase: { skipped: number; transportFailures: number; statuses: Record<string, number> }): boolean {
  return after - before === accounts && phase.skipped === 0 && phase.transportFailures === 0
    && phase.statuses[200] === accounts && Object.keys(phase.statuses).length === 1;
}

export function remainingReadinessBudget(deadline: number, now: number, maximum: number): number {
  return Math.max(0, Math.min(maximum, Math.floor(deadline - now)));
}

/** Aggregates only source-backed fields; raw process lines and identities are never retained. */
export class ColdReadEvidence {
  private readonly metrics: Record<Phase, Record<string, Metric>> = { cold: {}, warm: {} };
  private readonly requests: Record<Phase, number> = { cold: 0, warm: 0 };
  private readonly incomplete: Record<Phase, number> = { cold: 0, warm: 0 };
  private readonly late: Record<Phase, number> = { cold: 0, warm: 0 };
  private readonly coverage: Record<Phase, Record<string, number>> = { cold: {}, warm: {} };
  private readonly maximumPending: Record<Phase, number> = { cold: 0, warm: 0 };
  private readonly maximumDropped: Record<Phase, number> = { cold: 0, warm: 0 };
  private readonly coverageByOperation: Record<Phase, Record<string, number>> = { cold: {}, warm: {} };
  private readonly unmeasured: Record<Phase, Record<string, number>> = { cold: {}, warm: {} };
  private readonly missingSnapshots: Record<Phase, number> = { cold: 0, warm: 0 };
  private readonly failureFamilies: Record<Phase, Record<string, number>> = { cold: {}, warm: {} };
  private invalid = 0;
  private buffered = '';
  private droppingLine = false;
  private oversizedLines = 0;
  private readonly limiterFailures: Record<string, number> = {};

  constructor(private readonly accounts: number) {}

  observeChunk(chunk: string): void {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf('\n', start);
      const end = newline < 0 ? chunk.length : newline;
      this.append(chunk.slice(start, end));
      if (newline < 0) return;
      if (!this.droppingLine) this.observeLine(this.buffered);
      this.buffered = '';
      this.droppingLine = false;
      start = end + 1;
    }
  }

  private append(fragment: string): void {
    if (this.droppingLine) return;
    if (this.buffered.length + fragment.length > 16384) {
      this.buffered = '';
      this.droppingLine = true;
      this.oversizedLines++;
      return;
    }
    this.buffered += fragment;
  }

  observeLine(line: string): void {
    if (line.length > 16384) return;
    if (line.startsWith('BILLING_RATE_LIMIT_DIAGNOSTIC ')) {
      this.observeLimiter(line);
      return;
    }
    if (!line.includes('billing.stage-timing')) return;
    try {
      const value: unknown = JSON.parse(line.slice(line.indexOf('{')));
      this.observe(value);
    } catch {
      this.invalid++;
    }
  }

  private observeLimiter(line: string): void {
    try {
      const value: unknown = JSON.parse(line.slice('BILLING_RATE_LIMIT_DIAGNOSTIC '.length));
      if (!value || typeof value !== 'object') { this.invalid++; return; }
      const row = value as Record<string, unknown>;
      if (!limiterReasons.has(String(row.reason)) || boundedCount(row.pending) < 0 || Number(row.pending) > 64
        || boundedCount(row.elapsedMs) < 0) { this.invalid++; return; }
      const reason = String(row.reason);
      this.limiterFailures[reason] = (this.limiterFailures[reason] ?? 0) + 1;
    } catch {
      this.invalid++;
    }
  }

  observe(value: unknown): void {
    if (!value || typeof value !== 'object') { this.invalid++; return; }
    const row = value as Record<string, unknown>;
    const phase = this.phase(row.requestId);
    if (!phase) return;
    if (!stages.has(String(row.stage)) || !operations.has(String(row.operation)) || !outcomes.has(String(row.outcome))) {
      this.invalid++;
      return;
    }
    if (row.stage === 'request') {
      this.requests[phase]++;
      const coverage = ['observed', 'pending', 'dropped', 'unknown'].includes(String(row.diagnosticCoverage)) ? String(row.diagnosticCoverage) : 'other';
      this.coverage[phase][coverage] = (this.coverage[phase][coverage] ?? 0) + 1;
      const key = row.operation + '/' + coverage;
      this.coverageByOperation[phase][key] = (this.coverageByOperation[phase][key] ?? 0) + 1;
      if (boundedCount(row.pendingStages) < 0 || boundedCount(row.droppedStages) < 0) this.missingSnapshots[phase]++;
      this.maximumPending[phase] = Math.max(this.maximumPending[phase], boundedCount(row.pendingStages));
      this.maximumDropped[phase] = Math.max(this.maximumDropped[phase], boundedCount(row.droppedStages));
      if (row.diagnosticCoverage !== 'observed' || row.pendingStages !== 0 || row.droppedStages !== 0) this.incomplete[phase]++;
    }
    if (row.afterRequestEnd === true) this.late[phase]++;
    if (row.timingMeasured !== true || row.outcome === 'unobserved') {
      this.incomplete[phase]++;
      const pool = row.pool === 'financial' || row.pool === 'limiter' ? row.pool : 'none';
      const key = [row.operation, row.stage, pool, row.outcome].join('/');
      this.unmeasured[phase][key] = (this.unmeasured[phase][key] ?? 0) + 1;
      return;
    }
    if (typeof row.durationMs !== 'number' || !Number.isFinite(row.durationMs) || row.durationMs < 0 || row.durationMs > 3600000) {
      this.invalid++;
      return;
    }
    const pool = row.stage === 'pool-acquire' || row.stage === 'query-execution' ? row.pool : 'none';
    if (!['none', 'financial', 'limiter'].includes(String(pool))) { this.invalid++; return; }
    const key = [row.operation, row.stage, pool].join('/');
    const metric = this.metrics[phase][key] ??= { count: 0, totalMs: 0, maximumMs: 0, failed: 0 };
    metric.count++;
    metric.totalMs += row.durationMs;
    metric.maximumMs = Math.max(metric.maximumMs, row.durationMs);
    if (row.outcome !== 'success') metric.failed++;
    if (row.outcome === 'failed') {
      const family = ['lock-timeout', 'query-cancelled', 'connection', 'unknown'].includes(String(row.failureFamily))
        ? String(row.failureFamily) : 'unknown';
      const failure = [row.stage, pool, family].join('/');
      this.failureFamilies[phase][failure] = (this.failureFamilies[phase][failure] ?? 0) + 1;
    }
  }

  summary() {
    return { metrics: this.metrics, requests: this.requests, incomplete: this.incomplete, late: this.late,
      coverage: this.coverage, maximumPending: this.maximumPending, maximumDropped: this.maximumDropped,
      coverageByOperation: this.coverageByOperation, unmeasured: this.unmeasured, missingSnapshots: this.missingSnapshots,
      failureFamilies: this.failureFamilies,
      limiterFailures: this.limiterFailures,
      timingComplete: this.incomplete.cold + this.incomplete.warm + this.invalid + this.oversizedLines === 0,
      invalid: this.invalid, oversizedLines: this.oversizedLines };
  }

  private phase(value: unknown): Phase | undefined {
    if (typeof value !== 'string' || !/^[12][a-f0-9]{31}$/.test(value)) return undefined;
    const index = Number.parseInt(value.slice(1), 16);
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.accounts) return undefined;
    return value[0] === '1' ? 'cold' : 'warm';
  }
}

function boundedCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1000000 ? value : -1;
}
