import type { Knex } from 'knex';
import { stageTimingDiagnostics, type FinishTiming, type StageTimingDiagnostics, type TimingFailure, type TimingPool } from './StageTimingDiagnostics.js';

export class DatabaseStageTiming {
  private readonly acquisitions = new Map<number, FinishTiming>();
  private readonly queries = new Map<string, FinishTiming>();
  private readonly capacity: number;
  private pool: Knex['client']['pool'] | undefined;
  private stopped = false;

  constructor(private readonly database: Knex, private readonly name: TimingPool,
    private readonly diagnostics: StageTimingDiagnostics = stageTimingDiagnostics, capacity = 256) {
    this.capacity = Number.isSafeInteger(capacity) && capacity > 0 ? Math.min(capacity, 256) : 256;
    if (!diagnostics.enabled) return;
    try {
      this.pool = database.client.pool;
      if (!this.pool) diagnostics.observationUnavailable();
      this.pool?.on('acquireRequest', this.acquire);
      this.pool?.on('acquireSuccess', this.acquired);
      this.pool?.on('acquireFail', this.acquireFailed);
      this.pool?.on('poolDestroyRequest', this.dispose);
      database.on('query', this.query);
      database.on('query-response', this.responded);
      database.on('query-error', this.queryFailed);
    } catch {
      diagnostics.observationUnavailable();
      this.dispose();
    }
  }

  dispose = (): void => {
    if (!this.diagnostics.enabled || this.stopped) return;
    this.stopped = true;
    const pool = this.pool;
    for (const remove of [
      () => pool?.removeListener('acquireRequest', this.acquire),
      () => pool?.removeListener('acquireSuccess', this.acquired),
      () => pool?.removeListener('acquireFail', this.acquireFailed),
      () => pool?.removeListener('poolDestroyRequest', this.dispose),
      () => this.database.removeListener('query', this.query),
      () => this.database.removeListener('query-response', this.responded),
      () => this.database.removeListener('query-error', this.queryFailed)
    ]) this.observe(remove);

    for (const finish of [...this.acquisitions.values(), ...this.queries.values()]) this.observe(() => finish('unobserved'));
    this.acquisitions.clear();
    this.queries.clear();
  };

  private acquire = (id: number): void => {
    this.observe(() => this.beginAcquisition(id));
  };

  private beginAcquisition(id: number): void {
    if (this.stopped) return;
    const finish = this.diagnostics.start('pool-acquire', this.name);
    if (!finish) return;
    if (!Number.isSafeInteger(id) || this.acquisitions.size >= this.capacity || this.acquisitions.has(id)) {
      finish('unobserved');
      return;
    }
    this.acquisitions.set(id, finish);
  }

  private acquired = (id: number): void => {
    this.observe(() => this.complete(this.acquisitions, id, 'success'));
  };

  private acquireFailed = (id: number, error: unknown): void => {
    this.observe(() => this.complete(this.acquisitions, id, 'failed', failureFamily(error)));
  };

  private query = (value: unknown): void => {
    this.observe(() => this.beginQuery(value));
  };

  private beginQuery(value: unknown): void {
    if (this.stopped) return;
    const finish = this.diagnostics.start('query-execution', this.name);
    if (!finish) return;
    const id = queryIdentity(value);
    if (!id || this.queries.size >= this.capacity || this.queries.has(id)) {
      finish('unobserved');
      return;
    }
    this.queries.set(id, finish);
  }

  private responded = (_response: unknown, value: unknown): void => {
    this.observe(() => this.completeQuery(value, 'success'));
  };

  private queryFailed = (error: unknown, value: unknown): void => {
    this.observe(() => this.completeQuery(value, 'failed', failureFamily(error)));
  };

  private completeQuery(value: unknown, outcome: 'success' | 'failed', failure?: TimingFailure): void {
    const id = queryIdentity(value);
    if (id) this.complete(this.queries, id, outcome, failure);
  }

  private complete<T>(map: Map<T, FinishTiming>, id: T, outcome: 'success' | 'failed', failure?: TimingFailure): void {
    const finish = map.get(id);
    map.delete(id);
    finish?.(outcome, undefined, failure);
  }

  private observe(action: () => unknown): void {
    try {
      action();
    } catch {
      this.diagnostics.observationUnavailable();
    }
  }
}

function queryIdentity(value: unknown): string | undefined {
  try {
    if (!value || typeof value !== 'object' || !('__knexQueryUid' in value)) return undefined;
    const id = value.__knexQueryUid;
    return typeof id === 'string' && id.length <= 128 ? id : undefined;
  } catch {
    return undefined;
  }
}

function failureFamily(error: unknown): TimingFailure {
  try {
    if (!error || typeof error !== 'object' || !('code' in error)) return 'unknown';
    const code = error.code;
    if (code === '55P03') return 'lock-timeout';
    if (code === '57014') return 'query-cancelled';
    if (typeof code === 'string' && (/^08[A-Z0-9]{3}$/.test(code) || connectionCodes.has(code))) return 'connection';
  } catch {
    // A diagnostic getter must not replace the original database failure.
  }
  return 'unknown';
}

const connectionCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT']);
