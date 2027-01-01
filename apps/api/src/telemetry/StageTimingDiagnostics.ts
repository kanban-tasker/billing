import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { context, trace, type Context } from '@opentelemetry/api';
import type { LoggerService } from '../logging/LoggerService.js';

export type TimingOperation = 'oauth-token' | 'plans' | 'status' | 'entitlements' | 'usage-summary' | 'other';
export type TimingStage = 'request' | 'service-auth' | 'service-client' | 'pool-acquire' | 'query-execution' | 'transport-retirement';
export type TimingPool = 'financial' | 'limiter';
export type TimingOutcome = 'success' | 'failed' | 'aborted' | 'unobserved';
export type TimingFailure = 'lock-timeout' | 'query-cancelled' | 'connection' | 'unknown';
export type FinishTiming = (outcome: TimingOutcome, statusCode?: number, failureFamily?: TimingFailure) => void;
export type TransportRetirementReason = 'io-inactivity' | 'socket-error' | 'remote-end' | 'server-error';
export type TransportRetirementPhase = 'initializing' | 'leased';
export type FinishTransportRetirement = (reason: TransportRetirementReason) => void;

type Pressure = { cpu: NodeJS.CpuUsage; loop: ReturnType<typeof performance.eventLoopUtilization> };
type RequestScope = {
  operation: TimingOperation;
  requestId: string;
  traceId?: string;
  parent: Context;
  events: number;
  transportRetired: boolean;
  dropped: number;
  pending: number;
  ended: boolean;
  unknown: boolean;
};

const operations = new Set(['oauth-token', 'plans', 'status', 'entitlements', 'usage-summary', 'other']);
const stages = new Set(['request', 'service-auth', 'service-client', 'pool-acquire', 'query-execution']);
const outcomes = new Set(['success', 'failed', 'aborted', 'unobserved']);
const failures = new Set(['lock-timeout', 'query-cancelled', 'connection', 'unknown']);
const transportReasons = new Set(['io-inactivity', 'socket-error', 'remote-end', 'server-error']);
const opaqueId = /^(?:[a-f0-9]{16}|[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/i;
const noop: FinishTiming = () => undefined;

export class StageTimingDiagnostics {
  public readonly enabled: boolean;
  private readonly scopes: AsyncLocalStorage<RequestScope> | undefined;
  private readonly maximumEvents: number;
  private logger: LoggerService | undefined;
  private incomplete = false;

  constructor(
    enabled = false,
    maximumEvents = 64,
    private readonly now: () => number = () => performance.now(),
    private readonly pressure: () => Pressure = () => ({ cpu: process.cpuUsage(), loop: performance.eventLoopUtilization() })
  ) {
    this.enabled = enabled === true;
    this.maximumEvents = Number.isSafeInteger(maximumEvents) && maximumEvents > 0 ? Math.min(maximumEvents, 64) : 64;
    this.scopes = this.enabled ? new AsyncLocalStorage<RequestScope>() : undefined;
  }

  bindLogger(logger: LoggerService): void {
    if (this.enabled) this.logger = logger;
  }

  observationUnavailable(): void {
    this.incomplete = true;
    const scope = this.currentScope();
    if (scope) scope.dropped++;
  }

  runRequest(operation: TimingOperation, requestId: string, run: (finish: FinishTiming) => void): void {
    if (!this.scopes || !operations.has(operation) || typeof requestId !== 'string' || !opaqueId.test(requestId)) {
      run(noop);
      return;
    }

    const scope = this.createScope(operation, requestId);
    if (!scope) {
      run(noop);
      return;
    }

    const finish = this.finishRequest(scope);
    let entered = false;
    try {
      this.scopes.run(scope, () => {
        entered = true;
        run(finish);
      });
    } catch (error) {
      if (entered) throw error;
      this.observationUnavailable();
      run(noop);
    }
  }

  start(stage: TimingStage, pool?: TimingPool): FinishTiming | undefined {
    const scope = this.currentScope();
    if (!scope) return undefined;
    if (!stages.has(stage) || stage === 'request' || pool !== undefined && pool !== 'financial' && pool !== 'limiter') {
      scope.dropped++;
      return undefined;
    }
    const started = this.readTime();
    if (started === undefined) {
      scope.dropped++;
      return undefined;
    }
    scope.pending++;
    let finished = false;
    return (outcome, _statusCode, failureFamily) => {
      if (finished) return;
      finished = true;
      scope.pending--;
      this.emit(scope, stage, outcome, started, pool, undefined, undefined, failureFamily);
    };
  }

  captureTransportRetirement(phase: TransportRetirementPhase): FinishTransportRetirement | undefined {
    const scope = this.currentScope();
    if (!scope || phase !== 'initializing' && phase !== 'leased') return undefined;
    const started = this.readTime();
    const before = this.readPressure();
    let finished = false;
    return reason => {
      if (finished || scope.transportRetired) return;
      finished = true;
      if (!transportReasons.has(reason)) {
        scope.dropped++;
        return;
      }
      // Failure-only lease window: healthy release discards this closure, not a pending stage.
      this.emit(scope, 'transport-retirement', 'failed', started, 'limiter', this.windowPressure(before),
        undefined, undefined, { transportReason: reason, transportPhase: phase });
    };
  }

  measure<T>(stage: TimingStage, work: () => PromiseLike<T>): PromiseLike<T> {
    const finish = this.start(stage);
    if (!finish) return work();
    try {
      return Promise.resolve(work()).then(value => {
        finish('success');
        return value;
      }, error => {
        finish('failed');
        throw error;
      });
    } catch (error) {
      finish('failed');
      throw error;
    }
  }

  private finishRequest(scope: RequestScope): FinishTiming {
    const started = this.readTime();
    const before = this.readPressure();
    let finished = false;
    return (outcome, statusCode) => {
      if (finished) return;
      finished = true;
      scope.ended = true;
      this.emit(scope, 'request', outcome, started, undefined, this.windowPressure(before), statusCode);
    };
  }

  private emit(scope: RequestScope, stage: TimingStage, outcome: TimingOutcome, started: number | undefined,
    pool?: TimingPool, pressure?: Record<string, number>, statusCode?: number, failureFamily?: TimingFailure,
    retirement?: { transportReason: TransportRetirementReason; transportPhase: TransportRetirementPhase }): void {
    try {
      // Keep one existing non-request slot for the first transport fault, even
      // after the always-emitted request record. No new per-request event budget.
      const limit = stage === 'transport-retirement' || scope.transportRetired ? this.maximumEvents : this.maximumEvents - 1;
      if (!outcomes.has(outcome) || stage !== 'request' &&
        (scope.events >= limit || stage === 'transport-retirement' && scope.transportRetired)) {
        scope.dropped++;
        return;
      }
      const duration = outcome === 'unobserved' ? { durationMs: 0, timingMeasured: false } : this.duration(started);
      if (!duration.timingMeasured || outcome === 'unobserved' || stage === 'request' && !pressure) scope.dropped++;
      if (failureFamily === 'unknown') scope.unknown = true;
      if (stage !== 'request') scope.events++;
      if (stage === 'transport-retirement') scope.transportRetired = true;

      context.with(scope.parent, () => this.logger?.info('billing.stage-timing', {
        operation: scope.operation,
        stage,
        outcome,
        ...duration,
        requestId: scope.requestId,
        ...optional('traceId', scope.traceId),
        ...optional('pool', pool),
        ...statusMetadata(statusCode),
        ...failureMetadata(failureFamily),
        ...(retirement ?? {}),
        diagnosticCoverage: this.coverage(scope),
        pendingStages: Math.min(scope.pending, 1000000),
        droppedStages: Math.min(scope.dropped, 1000000),
        afterRequestEnd: scope.ended && stage !== 'request',
        ...(pressure ?? {})
      }));
    } catch {
      scope.dropped++;
    }
  }

  private duration(started: number | undefined): { durationMs: number; timingMeasured: boolean } {
    const ended = this.readTime();
    const elapsed = started === undefined || ended === undefined ? Number.NaN : Math.round(ended - started);
    const timingMeasured = Number.isSafeInteger(elapsed) && elapsed >= 0 && elapsed <= 3600000;
    return { durationMs: timingMeasured ? elapsed : 0, timingMeasured };
  }

  private coverage(scope: RequestScope): string {
    if (scope.dropped) return 'dropped';
    if (scope.pending) return 'pending';
    return scope.unknown ? 'unknown' : 'observed';
  }

  private createScope(operation: TimingOperation, requestId: string): RequestScope | undefined {
    try {
      const parent = context.active();
      const traceId = trace.getSpan(parent)?.spanContext().traceId;
      return {
        operation,
        requestId,
        parent,
        ...(traceId && /^[a-f0-9]{32}$/.test(traceId) && traceId !== '0'.repeat(32) ? { traceId } : {}),
        events: 0,
        transportRetired: false,
        dropped: this.incomplete ? 1 : 0,
        pending: 0,
        ended: false,
        unknown: false
      };
    } catch {
      this.incomplete = true;
      return undefined;
    }
  }

  private currentScope(): RequestScope | undefined {
    try {
      return this.scopes?.getStore();
    } catch {
      this.incomplete = true;
      return undefined;
    }
  }

  private readTime(): number | undefined {
    try {
      return this.now();
    } catch {
      return undefined;
    }
  }

  private readPressure(): Pressure | undefined {
    try {
      return this.pressure();
    } catch {
      return undefined;
    }
  }

  private windowPressure(before: Pressure | undefined): Record<string, number> | undefined {
    try {
      return this.calculateWindowPressure(before);
    } catch {
      return undefined;
    }
  }

  private calculateWindowPressure(before: Pressure | undefined): Record<string, number> | undefined {
    const after = this.readPressure();
    if (!before || !after) return undefined;
    const active = after.loop.active - before.loop.active;
    const idle = after.loop.idle - before.loop.idle;
    const cpu = (after.cpu.user + after.cpu.system - before.cpu.user - before.cpu.system) / 1000;
    if (![active, idle, cpu].every(value => Number.isFinite(value) && value >= 0 && value <= 3600000000)) return undefined;
    return {
      processWindowCpuMs: Math.round(cpu),
      processWindowEventLoopUtilization: active + idle > 0 ? Math.round(active / (active + idle) * 1000) / 1000 : 0
    };
  }
}

function optional(name: 'traceId' | 'pool', value: string | undefined): Record<string, string> {
  return value ? { [name]: value } : {};
}

function statusMetadata(statusCode: number | undefined): Record<string, number> {
  return typeof statusCode === 'number' && Number.isSafeInteger(statusCode) && statusCode >= 100 && statusCode <= 599
    ? { statusCode }
    : {};
}

function failureMetadata(failureFamily: TimingFailure | undefined): Record<string, string> {
  return failureFamily && failures.has(failureFamily) ? { failureFamily } : {};
}

export const stageTimingDiagnostics = new StageTimingDiagnostics(process.env.BILLING_STAGE_TIMING_DIAGNOSTICS === 'true');
